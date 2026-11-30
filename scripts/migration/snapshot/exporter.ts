import { appendFile, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { GetObjectCommand, ListObjectsV2Command, type S3Client } from '@aws-sdk/client-s3';
import { isGzip, mapPool, md5, sha256, type Logger } from '../util/common';
import {
  SNAPSHOT_FORMAT,
  assertUniqueEntries,
  caseCollisions,
  newSnapshotId,
  validateManifest,
  fileNameForKey,
  type SnapshotEntry,
  type SnapshotManifest,
  type SnapshotSourceInfo,
} from './layout';
import { manifestBytes, publishSnapshot, type SnapshotWriter } from './store';

export interface ListedObject {
  /** Full key in the bucket, including any prefix. */
  key: string;
  size: number;
  etag?: string;
  lastModified?: string;
}

export interface FetchedObject {
  bytes: Buffer;
  contentLength?: number;
  etag?: string;
  contentType?: string;
  contentEncoding?: string;
  lastModified?: string;
}

/**
 * The only view of the legacy bucket the exporter gets. It can list and read,
 * nothing else: the implementation below only ever builds ListObjectsV2 and
 * GetObject commands, which is also all the IAM policy allows.
 */
export interface ReadOnlyBucket {
  readonly bucket: string;
  list(prefix: string): AsyncIterable<ListedObject>;
  get(key: string): Promise<FetchedObject>;
}

export class S3ReadOnlyBucket implements ReadOnlyBucket {
  constructor(
    private readonly client: S3Client,
    readonly bucket: string,
  ) {}

  async *list(prefix: string): AsyncIterable<ListedObject> {
    let token: string | undefined;
    do {
      const page = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: prefix || undefined,
          ContinuationToken: token,
        }),
      );
      for (const obj of page.Contents ?? []) {
        if (obj.Key === undefined) continue;
        yield {
          key: obj.Key,
          size: obj.Size ?? 0,
          etag: obj.ETag,
          lastModified: obj.LastModified?.toISOString(),
        };
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
  }

  async get(key: string): Promise<FetchedObject> {
    const out = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    const body = out.Body as { transformToByteArray?: () => Promise<Uint8Array> } | undefined;
    if (!body || typeof body.transformToByteArray !== 'function') {
      throw new Error(`GetObject ${key} returned no body`);
    }
    return {
      bytes: Buffer.from(await body.transformToByteArray()),
      contentLength: out.ContentLength,
      etag: out.ETag,
      contentType: out.ContentType,
      contentEncoding: out.ContentEncoding,
      lastModified: out.LastModified?.toISOString(),
    };
  }
}

export interface ExportOptions {
  source: ReadOnlyBucket;
  /** Prefix to list; stripped from keys. '' reads the whole bucket. */
  prefix?: string;
  region?: string;
  /**
   * The writer for the snapshot with this id. Every new snapshot gets a new
   * id (when it was taken plus a random suffix), so a refresh never
   * overwrites, or hides behind, an earlier complete snapshot.
   */
  destination: (id: string) => SnapshotWriter;
  /**
   * Local JSONL journal of verified objects. An unfinished export resumes
   * from it; a finished one is archived and a new snapshot is started.
   */
  journalPath: string;
  /** Clock for the takenAt of a new snapshot (tests pin it). */
  now?: () => string;
  /** Id for a new snapshot (tests pin it). */
  newId?: (takenAt: string) => string;
  concurrency?: number;
  retries?: number;
  /** Accept objects whose ETag looks like an MD5 but does not match the bytes. */
  allowEtagMismatch?: boolean;
  log?: Logger;
  /** Injected for tests so retries do not sleep. */
  sleep?: (ms: number) => Promise<void>;
}

export interface ExportFailure {
  key: string;
  reason: string;
}

export interface ExportResult {
  /** Null when any object failed: an incomplete snapshot gets no manifest. */
  manifest: SnapshotManifest | null;
  takenAt: string;
  /** Where this snapshot is (or, while unfinished, will be). */
  location: string;
  /** True when this run continued an unfinished export. */
  resumedExport: boolean;
  listed: number;
  downloaded: number;
  resumed: number;
  failures: ExportFailure[];
}

interface JournalStart {
  type: 'start';
  takenAt: string;
  id: string;
  source: SnapshotSourceInfo;
  destination: string;
}

interface JournalObject {
  type: 'object';
  entry: SnapshotEntry;
}

/** Written (and synced) just before the manifest and marker are published. */
interface JournalPublishing {
  type: 'publishing';
  manifestSha256: string;
}

interface JournalComplete {
  type: 'complete';
  manifestSha256: string;
}

type JournalLine = JournalStart | JournalObject | JournalPublishing | JournalComplete;

async function readJournal(file: string): Promise<JournalLine[]> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const lines: JournalLine[] = [];
  for (const raw of text.split('\n')) {
    if (!raw.trim()) continue;
    try {
      lines.push(JSON.parse(raw) as JournalLine);
    } catch {
      // A line cut short by a crash; the object is simply fetched again.
    }
  }
  return lines;
}

async function appendSynced(file: string, line: object): Promise<void> {
  const fh = await open(file, 'a');
  try {
    await fh.appendFile(`${JSON.stringify(line)}\n`);
    await fh.datasync();
  } finally {
    await fh.close();
  }
}

async function writeSynced(file: string, bytes: Uint8Array): Promise<void> {
  const fh = await open(file, 'w');
  try {
    await fh.writeFile(bytes);
    await fh.datasync();
  } finally {
    await fh.close();
  }
}

const plainEtag = (etag?: string) => (etag ?? '').replace(/"/g, '');
const looksLikeMd5 = (etag?: string) => /^[0-9a-f]{32}$/.test(plainEtag(etag));

export async function exportSnapshot(opts: ExportOptions): Promise<ExportResult> {
  const log = opts.log ?? (() => {});
  const prefix = opts.prefix ?? '';
  const retries = opts.retries ?? 3;
  const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const source: SnapshotSourceInfo = {
    type: 's3',
    bucket: opts.source.bucket,
    prefix,
    ...(opts.region ? { region: opts.region } : {}),
  };

  const pendingPath = `${opts.journalPath}.manifest`;
  let journal = await readJournal(opts.journalPath);
  let start = journal.find((l): l is JournalStart => l.type === 'start');
  const publishing = journal.find((l): l is JournalPublishing => l.type === 'publishing');
  const unfinished = start !== undefined && !journal.some((l) => l.type === 'complete');
  if (start && unfinished) {
    // Before replaying anything, the journal must be for exactly this export:
    // same source bucket and prefix, same destination.
    const sameSource =
      start.source.bucket === source.bucket &&
      start.source.prefix === source.prefix &&
      (start.source.region ?? source.region) === (source.region ?? start.source.region);
    if (!sameSource) {
      throw new Error(
        `journal ${opts.journalPath} belongs to an unfinished export of s3://${start.source.bucket}/${start.source.prefix}, not s3://${source.bucket}/${prefix}; finish it with the same command, or move the journal away`,
      );
    }
    const there = opts.destination(start.id).location;
    if (there !== start.destination) {
      throw new Error(
        `journal ${opts.journalPath} belongs to an unfinished export to ${start.destination}, not ${there}; finish it with the same command, or move the journal away`,
      );
    }
  }
  if (start && unfinished && publishing) {
    // A crash while publishing: the manifest is saved locally; publish it again.
    const bytes = await readFile(pendingPath);
    if (sha256(bytes) !== publishing.manifestSha256) {
      throw new Error(`${pendingPath} does not match the manifest the journal recorded`);
    }
    const manifest = validateManifest(JSON.parse(bytes.toString('utf8')));
    if (manifest.source.bucket !== source.bucket || manifest.source.prefix !== source.prefix) {
      throw new Error(`${pendingPath} is a snapshot of another source`);
    }
    const writer = opts.destination(start.id);
    await publishSnapshot(writer, manifest);
    await appendSynced(opts.journalPath, {
      type: 'complete',
      manifestSha256: publishing.manifestSha256,
    });
    log(`Finished publishing the snapshot taken at ${start.takenAt}`);
    return {
      manifest,
      takenAt: start.takenAt,
      location: writer.location,
      resumedExport: true,
      listed: manifest.keys.length,
      downloaded: 0,
      resumed: manifest.keys.length,
      failures: [],
    };
  }
  if (start && journal.some((l) => l.type === 'complete')) {
    // That export finished: keep its journal next to it and start a new one.
    await rename(opts.journalPath, `${opts.journalPath}.${start.id}.done`);
    await rm(pendingPath, { force: true });
    log(`The last export (${start.takenAt}) is complete; starting a new snapshot`);
    journal = [];
    start = undefined;
  }
  let takenAt: string;
  let writer: SnapshotWriter;
  if (start) {
    // Source and destination were checked above.
    takenAt = start.takenAt;
    writer = opts.destination(start.id);
    log(`Resuming the unfinished snapshot taken at ${takenAt}`);
  } else {
    takenAt = opts.now?.() ?? new Date().toISOString();
    const id = (opts.newId ?? newSnapshotId)(takenAt);
    writer = opts.destination(id);
    if (await writer.hasManifest()) {
      throw new Error(`${writer.location} already holds a snapshot; refusing to overwrite it`);
    }
    await mkdir(path.dirname(opts.journalPath), { recursive: true });
    const line: JournalStart = { type: 'start', takenAt, id, source, destination: writer.location };
    await writeFile(opts.journalPath, `${JSON.stringify(line)}\n`);
  }
  const resumedExport = start !== undefined;
  const done = new Map<string, SnapshotEntry>();
  for (const l of journal) if (l.type === 'object') done.set(l.entry.key, l.entry);

  log(`Listing s3://${source.bucket}/${prefix}`);
  const listed: ListedObject[] = [];
  for await (const obj of opts.source.list(prefix)) {
    if (!obj.key.startsWith(prefix)) continue;
    listed.push(obj);
  }
  listed.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  log(`Listed ${listed.length} objects`);

  // Case-only clashes are found up front, so file names never depend on download order.
  const collisions = caseCollisions(listed.map((o) => o.key.slice(prefix.length)));
  const entries: (SnapshotEntry | null)[] = listed.map(() => null);
  const failures: ExportFailure[] = [];
  let downloaded = 0;
  let resumed = 0;

  await mapPool(listed, opts.concurrency ?? 8, async (obj, index) => {
    const key = obj.key.slice(prefix.length);
    const previous = done.get(key);
    if (
      previous &&
      previous.size === obj.size &&
      plainEtag(previous.etag) === plainEtag(obj.etag)
    ) {
      // Local files are checked by hash; an S3 destination cannot be read
      // back by the copy role, so the journal is trusted there.
      const onDisk = await writer.existingSha256(previous.file);
      if (onDisk === undefined || onDisk === previous.sha256) {
        entries[index] = previous;
        resumed++;
        return;
      }
    }

    let lastError = 'unknown error';
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (attempt > 0) await sleep(250 * 2 ** (attempt - 1));
      try {
        const got = await opts.source.get(obj.key);
        const bytes = got.bytes;
        if (got.contentLength !== undefined && got.contentLength !== bytes.length) {
          lastError = `read ${bytes.length} bytes but GetObject reported ${got.contentLength}`;
          continue;
        }
        const changed = plainEtag(got.etag) !== '' && plainEtag(got.etag) !== plainEtag(obj.etag);
        if (!changed && bytes.length !== obj.size) {
          lastError = `read ${bytes.length} bytes but the listing reported ${obj.size}`;
          continue;
        }
        const etag = got.etag ?? obj.etag;
        let etagMatchesMd5: boolean | undefined;
        if (looksLikeMd5(etag)) {
          etagMatchesMd5 = md5(bytes) === plainEtag(etag);
          if (!etagMatchesMd5 && !opts.allowEtagMismatch) {
            lastError = 'downloaded bytes do not match the object ETag (MD5)';
            continue;
          }
        }
        const gzip = isGzip(bytes);
        const file = fileNameForKey(key, gzip, collisions);
        await writer.writeObject(file, bytes);
        const written = await writer.existingSha256(file);
        if (written !== undefined && written !== sha256(bytes)) {
          lastError = 'the written file does not match the downloaded bytes';
          continue;
        }
        const entry: SnapshotEntry = {
          key,
          file,
          size: bytes.length,
          etag,
          etagMatchesMd5,
          sha256: sha256(bytes),
          lastModified: got.lastModified ?? obj.lastModified,
          contentType: got.contentType,
          contentEncoding: got.contentEncoding,
          gzip,
          ...(changed ? { changedDuringSnapshot: true } : {}),
        };
        await appendFile(opts.journalPath, `${JSON.stringify({ type: 'object', entry })}\n`);
        entries[index] = entry;
        downloaded++;
        if (downloaded % 250 === 0) log(`Downloaded ${downloaded} objects`);
        return;
      } catch (err) {
        lastError = (err as Error).message || String(err);
      }
    }
    failures.push({ key, reason: lastError });
  });

  if (failures.length > 0) {
    log(
      `${failures.length} objects failed; no manifest written. Run the same command again to resume.`,
    );
    return {
      manifest: null,
      takenAt,
      location: writer.location,
      resumedExport,
      listed: listed.length,
      downloaded,
      resumed,
      failures,
    };
  }

  const keys = entries.filter((e): e is SnapshotEntry => e !== null);
  assertUniqueEntries(keys);
  const manifest: SnapshotManifest = {
    format: SNAPSHOT_FORMAT,
    source,
    takenAt,
    completedAt: new Date().toISOString(),
    objectCount: keys.length,
    totalBytes: keys.reduce((sum, e) => sum + e.size, 0),
    keys,
  };
  // Save the manifest locally and journal that publishing starts, so a crash
  // between writing manifest.json and complete.json is finished on the next run.
  const bytes = manifestBytes(manifest);
  const manifestSha256 = sha256(bytes);
  await writeSynced(pendingPath, bytes);
  await appendSynced(opts.journalPath, {
    type: 'publishing',
    manifestSha256,
  } satisfies JournalPublishing);
  await publishSnapshot(writer, manifest);
  await appendSynced(opts.journalPath, {
    type: 'complete',
    manifestSha256,
  } satisfies JournalComplete);
  await rm(pendingPath, { force: true });
  log(`Snapshot complete: ${keys.length} objects in ${writer.location}`);
  return {
    manifest,
    takenAt,
    location: writer.location,
    resumedExport,
    listed: listed.length,
    downloaded,
    resumed,
    failures,
  };
}

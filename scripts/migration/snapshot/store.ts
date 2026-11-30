import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { sha256 } from '../util/common';
import { GetObjectCommand, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import {
  COMPLETE_FILE,
  MANIFEST_FILE,
  SNAPSHOT_FORMAT,
  validateManifest,
  type SnapshotEntry,
  type SnapshotManifest,
} from './layout';

/** Where a snapshot lives: a local folder or `s3://bucket/prefix/`. */
export type SnapshotLocation =
  { kind: 'local'; dir: string } | { kind: 's3'; bucket: string; prefix: string };

export function parseLocation(value: string): SnapshotLocation {
  const m = /^s3:\/\/([^/]+)\/?(.*)$/.exec(value);
  if (m?.[1] !== undefined) {
    const rest = m[2] ?? '';
    return { kind: 's3', bucket: m[1], prefix: rest && !rest.endsWith('/') ? `${rest}/` : rest };
  }
  return { kind: 'local', dir: path.resolve(value) };
}

export function describeLocation(loc: SnapshotLocation): string {
  return loc.kind === 'local' ? loc.dir : `s3://${loc.bucket}/${loc.prefix}`;
}

/** manifest.json's bytes, exactly as written. */
export function manifestBytes(manifest: SnapshotManifest): Buffer {
  return Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
}

/**
 * complete.json, written after manifest.json, records the manifest's hash.
 * A snapshot is only readable when both are there and agree, so a crash
 * between the two can never leave something that looks complete.
 */
export function completionBytes(manifestSha256: string): Buffer {
  return Buffer.from(`${JSON.stringify({ format: SNAPSHOT_FORMAT, manifestSha256 })}\n`);
}

function checkedManifest(location: string, manifest: Buffer | null, completion: Buffer | null) {
  if (!manifest || !completion) {
    throw new Error(
      `the snapshot at ${location} is incomplete (no ${manifest ? COMPLETE_FILE : MANIFEST_FILE}); run the snapshot command again to finish it`,
    );
  }
  const marker = JSON.parse(completion.toString('utf8')) as { manifestSha256?: string };
  if (marker.manifestSha256 !== sha256(manifest)) {
    throw new Error(
      `the snapshot at ${location} has a manifest that does not match ${COMPLETE_FILE}`,
    );
  }
  return {
    manifest: validateManifest(JSON.parse(manifest.toString('utf8'))),
    hash: marker.manifestSha256,
  };
}

/** Publishes a finished snapshot: the manifest first, then the completion marker. */
export async function publishSnapshot(
  writer: SnapshotWriter,
  manifest: SnapshotManifest,
): Promise<string> {
  const bytes = manifestBytes(manifest);
  const hash = sha256(bytes);
  await writer.writeFile(MANIFEST_FILE, bytes, 'application/json');
  await writer.writeFile(COMPLETE_FILE, completionBytes(hash), 'application/json');
  return hash;
}

export interface SnapshotReader {
  readonly location: string;
  readManifest(): Promise<SnapshotManifest>;
  readVerifiedManifest?(): Promise<{ manifest: SnapshotManifest; hash: string }>;
  /** The stored bytes of one entry, or null when the file is missing. */
  readObject(entry: SnapshotEntry): Promise<Buffer | null>;
}

export interface SnapshotWriter {
  readonly location: string;
  writeObject(file: string, bytes: Uint8Array): Promise<void>;
  /**
   * sha256 of an already written file, null when it is missing, undefined
   * when the destination cannot be read back (an S3 snapshot bucket).
   */
  existingSha256(file: string): Promise<string | null | undefined>;
  /** True when a manifest or completion marker is already there. */
  hasManifest(): Promise<boolean>;
  /** Writes manifest.json or complete.json. Use `publishSnapshot`. */
  writeFile(
    name: typeof MANIFEST_FILE | typeof COMPLETE_FILE,
    bytes: Uint8Array,
    contentType: string,
  ): Promise<void>;
}

export class LocalSnapshot implements SnapshotReader, SnapshotWriter {
  constructor(readonly dir: string) {}

  get location() {
    return this.dir;
  }

  private resolve(file: string): string {
    const full = path.resolve(this.dir, file);
    if (!full.startsWith(path.resolve(this.dir) + path.sep)) {
      throw new Error(`refusing a path outside the snapshot: ${file}`);
    }
    return full;
  }

  async readManifest(): Promise<SnapshotManifest> {
    return (await this.readVerifiedManifest()).manifest;
  }

  async readVerifiedManifest() {
    const read = (name: string) => readFile(path.join(this.dir, name)).catch(() => null);
    return checkedManifest(this.dir, await read(MANIFEST_FILE), await read(COMPLETE_FILE));
  }

  async readObject(entry: SnapshotEntry): Promise<Buffer | null> {
    try {
      return await readFile(this.resolve(entry.file));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  async writeObject(file: string, bytes: Uint8Array): Promise<void> {
    const full = this.resolve(file);
    await mkdir(path.dirname(full), { recursive: true });
    const tmp = `${full}.partial`;
    await writeFile(tmp, bytes);
    await rename(tmp, full);
  }

  async existingSha256(file: string): Promise<string | null> {
    try {
      return sha256(await readFile(this.resolve(file)));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  async hasManifest(): Promise<boolean> {
    for (const name of [MANIFEST_FILE, COMPLETE_FILE]) {
      try {
        await stat(path.join(this.dir, name));
        return true;
      } catch {
        // Not there.
      }
    }
    return false;
  }

  async writeFile(name: string, bytes: Uint8Array): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const full = path.join(this.dir, name);
    await writeFile(`${full}.partial`, bytes);
    await rename(`${full}.partial`, full);
  }
}

async function bodyBytes(body: unknown): Promise<Buffer> {
  const b = body as { transformToByteArray?: () => Promise<Uint8Array> } | undefined;
  if (!b || typeof b.transformToByteArray !== 'function') throw new Error('empty S3 body');
  return Buffer.from(await b.transformToByteArray());
}

/** Reads a snapshot from an S3 prefix (for example the staging snapshot bucket). GetObject only. */
export class S3SnapshotReader implements SnapshotReader {
  constructor(
    private readonly client: S3Client,
    private readonly bucket: string,
    private readonly prefix: string,
  ) {}

  get location() {
    return `s3://${this.bucket}/${this.prefix}`;
  }

  async #get(name: string): Promise<Buffer | null> {
    try {
      const out = await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: `${this.prefix}${name}` }),
      );
      return await bodyBytes(out.Body);
    } catch (err) {
      const errName = (err as { name?: string }).name;
      if (errName === 'NoSuchKey' || errName === 'NotFound') return null;
      throw err;
    }
  }

  async readManifest(): Promise<SnapshotManifest> {
    return (await this.readVerifiedManifest()).manifest;
  }

  async readVerifiedManifest() {
    return checkedManifest(
      this.location,
      await this.#get(MANIFEST_FILE),
      await this.#get(COMPLETE_FILE),
    );
  }

  async readObject(entry: SnapshotEntry): Promise<Buffer | null> {
    try {
      const out = await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: `${this.prefix}${entry.file}` }),
      );
      return await bodyBytes(out.Body);
    } catch (err) {
      const name = (err as { name?: string }).name;
      if (name === 'NoSuchKey' || name === 'NotFound') return null;
      throw err;
    }
  }
}

/**
 * Writes a snapshot under an S3 prefix with PutObject only, which is all the
 * snapshot-copy role may do in the staging bucket. It cannot list or read
 * back, so resuming relies on the local progress journal.
 */
export class S3SnapshotWriter implements SnapshotWriter {
  constructor(
    private readonly client: S3Client,
    private readonly bucket: string,
    private readonly prefix: string,
  ) {}

  get location() {
    return `s3://${this.bucket}/${this.prefix}`;
  }

  async writeObject(file: string, bytes: Uint8Array): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: `${this.prefix}${file}`,
        Body: bytes,
        ContentType: 'application/octet-stream',
        ContentLength: bytes.length,
      }),
    );
  }

  existingSha256(): Promise<undefined> {
    return Promise.resolve(undefined);
  }

  /** The copy role cannot read the bucket; every snapshot gets a new prefix instead. */
  hasManifest(): Promise<boolean> {
    return Promise.resolve(false);
  }

  async writeFile(name: string, bytes: Uint8Array, contentType: string): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: `${this.prefix}${name}`,
        Body: bytes,
        ContentType: contentType,
        ContentLength: bytes.length,
      }),
    );
  }
}

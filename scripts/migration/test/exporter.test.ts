import assert from 'node:assert/strict';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { beforeEach, describe, it } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import {
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  type GetObjectCommandInput,
  type GetObjectCommandOutput,
  type ListObjectsV2CommandInput,
  type PutObjectCommandInput,
} from '@aws-sdk/client-s3';
import { S3ReadOnlyBucket, exportSnapshot } from '../snapshot/exporter';
import {
  LocalSnapshot,
  S3SnapshotReader,
  S3SnapshotWriter,
  manifestBytes,
} from '../snapshot/store';
import { scanSnapshot } from '../legacy/scan';
import { md5, must } from '../util/common';
import { assertUniqueEntries, fileNameForKey, newSnapshotId } from '../snapshot/layout';
import { gzipStable } from './fixtures/legacy-template';
import { realStoredBytes } from './fixtures/generate';
import { tempDir } from './helpers';

interface FakeObject {
  key: string;
  bytes: Buffer;
  contentEncoding?: string;
  contentType?: string;
}

const prod = new S3Client({ region: 'us-east-1' });
const source = mockClient(prod);
const staging = new S3Client({ region: 'us-east-1' });
const stagingMock = mockClient(staging);

function body(bytes: Buffer) {
  return {
    transformToByteArray: () => Promise.resolve(new Uint8Array(bytes)),
  } as unknown as GetObjectCommandOutput['Body'];
}

/** Serves `objects` as a bucket listing in pages of two, and their bodies. */
function serve(
  objects: FakeObject[],
  tweak: {
    getBytes?: (o: FakeObject, call: number) => Buffer;
    etag?: (o: FakeObject) => string;
  } = {},
) {
  const sorted = [...objects].sort((a, b) => (a.key < b.key ? -1 : 1));
  const etag = (o: FakeObject) => tweak.etag?.(o) ?? `"${md5(o.bytes)}"`;
  source.on(ListObjectsV2Command).callsFake((input: ListObjectsV2CommandInput) => {
    const start = input.ContinuationToken ? Number(input.ContinuationToken) : 0;
    const visible = sorted.filter((o) => o.key.startsWith(input.Prefix ?? ''));
    const page = visible.slice(start, start + 2);
    const more = start + 2 < visible.length;
    return {
      Contents: page.map((o) => ({
        Key: o.key,
        Size: o.bytes.length,
        ETag: etag(o),
        LastModified: new Date('2020-07-15T05:16:52Z'),
      })),
      IsTruncated: more,
      NextContinuationToken: more ? String(start + 2) : undefined,
    };
  });
  const calls = new Map<string, number>();
  source.on(GetObjectCommand).callsFake((input: GetObjectCommandInput) => {
    const o = sorted.find((x) => x.key === input.Key);
    if (!o) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' });
    const n = (calls.get(o.key) ?? 0) + 1;
    calls.set(o.key, n);
    const bytes = tweak.getBytes?.(o, n) ?? o.bytes;
    return {
      Body: body(bytes),
      ContentLength: bytes.length,
      ETag: etag(o),
      ContentType: o.contentType ?? 'text/html',
      ContentEncoding: o.contentEncoding,
      LastModified: new Date('2020-07-15T05:16:52Z'),
    };
  });
}

function realObjects(): Promise<FakeObject[]> {
  return Promise.resolve([
    { key: 'qpJncGe8b', bytes: realStoredBytes('qpJncGe8b'), contentEncoding: 'gzip' },
    { key: '3hiz8afxa', bytes: realStoredBytes('3hiz8afxa') },
    {
      key: 'main.css',
      bytes: gzipStable('body{}'),
      contentEncoding: 'gzip',
      contentType: 'text/css',
    },
    {
      key: 'favicon-16x16.png',
      bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      contentType: 'image/png',
    },
    { key: 'index.html', bytes: gzipStable('<div id="root"></div>'), contentEncoding: 'gzip' },
  ]);
}

const noSleep = () => Promise.resolve();

function sentCommandNames(mock: typeof source) {
  return [...new Set(mock.calls().map((c) => (c.args[0] as object).constructor.name))].sort();
}

describe('snapshot exporter', () => {
  beforeEach(() => {
    source.reset();
    stagingMock.reset();
  });

  it('copies every object exactly as stored, sending only ListObjectsV2 and GetObject', async () => {
    const objects = await realObjects();
    serve(objects);
    const dir = await tempDir();
    const writer = new LocalSnapshot(dir);
    const result = await exportSnapshot({
      source: new S3ReadOnlyBucket(prod, 'longtweet.io'),
      destination: () => writer,
      journalPath: path.join(dir, '.progress.jsonl'),
      now: () => '2026-11-29T00:00:00.000Z',
      sleep: noSleep,
    });
    assert.deepEqual(result.failures, []);
    assert.deepEqual(sentCommandNames(source), ['GetObjectCommand', 'ListObjectsV2Command']);
    const manifest = await writer.readManifest();
    assert.equal(manifest.objectCount, objects.length);
    assert.equal(manifest.takenAt, '2026-11-29T00:00:00.000Z');
    assert.deepEqual(manifest.source, { type: 's3', bucket: 'longtweet.io', prefix: '' });
    const byKey = new Map(manifest.keys.map((k) => [k.key, k]));
    assert.equal(must(byKey.get('qpJncGe8b')).file, 'pages/qpJncGe8b.html.gz');
    assert.equal(
      must(byKey.get('3hiz8afxa')).file,
      'pages/3hiz8afxa.html',
      'stored uncompressed, so no .gz',
    );
    assert.equal(must(byKey.get('main.css')).file, 'pages/main%2Ecss.gz');
    for (const o of objects) {
      const entry = must(byKey.get(o.key));
      assert.deepEqual(
        await readFile(path.join(dir, entry.file)),
        o.bytes,
        `${o.key} bytes unchanged`,
      );
      assert.equal(entry.size, o.bytes.length);
      assert.equal(entry.etagMatchesMd5, true);
    }
    const scan = await scanSnapshot(writer);
    assert.equal(scan.objects.filter((o) => o.kind === 'post').length, 2);
  });

  it('never resumes a finished export: the next run is a new snapshot in a new folder', async () => {
    serve(await realObjects());
    const root = await tempDir();
    const times = ['2026-11-29T00:00:00.000Z', '2026-11-30T00:00:00.000Z'];
    const opts = {
      source: new S3ReadOnlyBucket(prod, 'longtweet.io'),
      destination: (id: string) => new LocalSnapshot(path.join(root, id)),
      journalPath: path.join(root, '.progress.jsonl'),
      now: () => must(times.shift()),
      sleep: noSleep,
    };
    const first = await exportSnapshot(opts);
    const second = await exportSnapshot(opts);
    assert.equal(second.resumedExport, false);
    assert.notEqual(second.location, first.location);
    assert.equal(second.takenAt, '2026-11-30T00:00:00.000Z');
    assert.equal((await new LocalSnapshot(first.location).readManifest()).takenAt, first.takenAt);
    assert.equal((await new LocalSnapshot(second.location).readManifest()).takenAt, second.takenAt);
    assert.ok(await readFile(`${opts.journalPath}.${path.basename(first.location)}.done`, 'utf8'));
  });

  it('a failed refresh leaves the earlier snapshot intact and its own folder without a manifest', async () => {
    const objects = await realObjects();
    let failing = false;
    serve(objects, {
      getBytes: (o) => (failing && o.key === 'main.css' ? Buffer.alloc(1) : o.bytes),
    });
    const root = await tempDir();
    const times = ['2026-11-29T00:00:00.000Z', '2026-11-30T00:00:00.000Z'];
    const opts = {
      source: new S3ReadOnlyBucket(prod, 'longtweet.io'),
      destination: (id: string) => new LocalSnapshot(path.join(root, id)),
      journalPath: path.join(root, '.progress.jsonl'),
      now: () => must(times.shift()),
      retries: 0,
      sleep: noSleep,
    };
    const first = await exportSnapshot(opts);
    failing = true;
    const refresh = await exportSnapshot(opts);
    assert.equal(refresh.manifest, null);
    assert.notEqual(refresh.location, first.location);
    assert.equal(await new LocalSnapshot(refresh.location).hasManifest(), false);
    assert.equal(
      (await new LocalSnapshot(first.location).readManifest()).objectCount,
      objects.length,
    );
    // Running again resumes the unfinished refresh, in its own folder.
    failing = false;
    const resumed = await exportSnapshot(opts);
    assert.equal(resumed.resumedExport, true);
    assert.equal(resumed.location, refresh.location);
    assert.ok(resumed.manifest);
  });

  it('checks resumed local files by hash and fetches a changed one again', async () => {
    const objects = await realObjects();
    let failing = true;
    serve(objects, {
      getBytes: (o) => (failing && o.key === 'main.css' ? Buffer.alloc(1) : o.bytes),
    });
    const dir = await tempDir();
    const opts = {
      source: new S3ReadOnlyBucket(prod, 'longtweet.io'),
      destination: () => new LocalSnapshot(dir),
      journalPath: path.join(dir, '.progress.jsonl'),
      retries: 0,
      sleep: noSleep,
    };
    assert.equal((await exportSnapshot(opts)).manifest, null);
    // Same size, different bytes: a size check would miss this.
    const file = path.join(dir, 'pages/qpJncGe8b.html.gz');
    const bytes = await readFile(file);
    bytes.writeUInt8(bytes.readUInt8(20) ^ 1, 20);
    await writeFile(file, bytes);
    failing = false;
    source.resetHistory();
    const resumed = await exportSnapshot(opts);
    assert.ok(resumed.manifest);
    assert.equal(source.commandCalls(GetObjectCommand, { Key: 'qpJncGe8b' }).length, 1);
    assert.deepEqual(await readFile(file), must(objects[0]).bytes);
  });

  it('gives two snapshots taken in the same second different folders', () => {
    const t = '2026-11-29T00:00:00.000Z';
    const a = newSnapshotId(t);
    const b = newSnapshotId(t);
    assert.notEqual(a, b);
    assert.match(a, /^2026-11-29T00-00-00Z-[0-9a-f]{8}$/);
  });

  it('never treats a snapshot without its completion marker as complete', async () => {
    serve(await realObjects());
    const dir = await tempDir();
    const snap = new LocalSnapshot(path.join(dir, 's'));
    const result = await exportSnapshot({
      source: new S3ReadOnlyBucket(prod, 'longtweet.io'),
      destination: () => snap,
      journalPath: path.join(dir, '.progress.jsonl'),
      sleep: noSleep,
    });
    await rm(path.join(snap.dir, 'complete.json'));
    await assert.rejects(snap.readManifest(), /incomplete \(no complete\.json\)/);
    // A marker for some other manifest does not count either.
    await writeFile(path.join(snap.dir, 'complete.json'), JSON.stringify({ manifestSha256: 'x' }));
    await assert.rejects(snap.readManifest(), /does not match/);
    assert.ok(must(result.manifest).objectCount > 0);
  });

  it('finishes publishing after a crash between the manifest and the marker', async () => {
    serve(await realObjects());
    const dir = await tempDir();
    const snap = new LocalSnapshot(path.join(dir, 's'));
    let crash = true;
    const crashing = Object.assign(Object.create(snap) as LocalSnapshot, {
      writeFile: async (name: string, bytes: Uint8Array) => {
        if (crash && name === 'complete.json') throw new Error('crash');
        await snap.writeFile(name, bytes);
      },
    });
    const opts = {
      source: new S3ReadOnlyBucket(prod, 'longtweet.io'),
      destination: () => crashing,
      journalPath: path.join(dir, '.progress.jsonl'),
      sleep: noSleep,
    };
    await assert.rejects(exportSnapshot(opts), /crash/);
    await assert.rejects(snap.readManifest(), /incomplete/, 'the manifest alone is not a snapshot');
    crash = false;
    source.resetHistory();
    const finished = await exportSnapshot(opts);
    assert.equal(finished.resumedExport, true);
    assert.equal(source.calls().length, 0, 'nothing is fetched again');
    const manifest = await snap.readManifest();
    assert.deepEqual(manifestBytes(manifest), manifestBytes(must(finished.manifest)));
    // And the next run starts a new snapshot.
    const next = await exportSnapshot({
      ...opts,
      destination: (id: string) => new LocalSnapshot(path.join(dir, id)),
    });
    assert.equal(next.resumedExport, false);
  });

  it('refuses to resume a journal with a different source or destination', async () => {
    const objects = await realObjects();
    let failing = true;
    serve(objects, {
      getBytes: (o) => (failing && o.key === 'main.css' ? Buffer.alloc(1) : o.bytes),
    });
    const dir = await tempDir();
    const journalPath = path.join(dir, '.progress.jsonl');
    const base = {
      source: new S3ReadOnlyBucket(prod, 'longtweet.io'),
      journalPath,
      retries: 0,
      sleep: noSleep,
    };
    const unfinished = await exportSnapshot({
      ...base,
      destination: (id: string) => new LocalSnapshot(path.join(dir, 'a', id)),
    });
    assert.equal(unfinished.manifest, null);
    failing = false;
    await assert.rejects(
      exportSnapshot({
        ...base,
        destination: (id: string) => new LocalSnapshot(path.join(dir, 'b', id)),
      }),
      /belongs to an unfinished export to .*\/a\//,
    );
    await assert.rejects(
      exportSnapshot({
        ...base,
        source: new S3ReadOnlyBucket(prod, 'other-bucket'),
        destination: (id: string) => new LocalSnapshot(path.join(dir, 'a', id)),
      }),
      /belongs to an unfinished export of s3:\/\/longtweet\.io\//,
    );
    await assert.rejects(
      exportSnapshot({
        ...base,
        prefix: 'copy/',
        destination: (id: string) => new LocalSnapshot(path.join(dir, 'a', id)),
      }),
      /belongs to an unfinished export of/,
    );
    // The same command still resumes it.
    const resumed = await exportSnapshot({
      ...base,
      destination: (id: string) => new LocalSnapshot(path.join(dir, 'a', id)),
    });
    assert.ok(resumed.manifest);
  });

  it('refuses to replay an interrupted publish into a different destination', async () => {
    serve(await realObjects());
    const dir = await tempDir();
    const snap = new LocalSnapshot(path.join(dir, 's'));
    const crashing = Object.assign(Object.create(snap) as LocalSnapshot, {
      writeFile: async (name: string, bytes: Uint8Array) => {
        if (name === 'complete.json') throw new Error('crash');
        await snap.writeFile(name, bytes);
      },
    });
    const journalPath = path.join(dir, '.progress.jsonl');
    const base = {
      source: new S3ReadOnlyBucket(prod, 'longtweet.io'),
      journalPath,
      sleep: noSleep,
    };
    await assert.rejects(exportSnapshot({ ...base, destination: () => crashing }), /crash/);
    const elsewhere = new LocalSnapshot(path.join(dir, 'elsewhere'));
    await assert.rejects(
      exportSnapshot({ ...base, destination: () => elsewhere }),
      /belongs to an unfinished export to/,
    );
    assert.equal(await elsewhere.hasManifest(), false, 'nothing was published there');
  });

  it('maps keys to files injectively and rejects duplicates', () => {
    const gz = fileNameForKey('fake12345', true);
    const plain = fileNameForKey('fake12345.html.gz', false);
    assert.equal(gz, 'pages/fake12345.html.gz');
    assert.notEqual(plain, gz);
    assert.equal(fileNameForKey('main.css', true), 'pages/main%2Ecss.gz');
    assert.equal(fileNameForKey('a~b', false), 'pages/a%7Eb.html');
    assert.throws(
      () =>
        assertUniqueEntries([
          { key: 'k', file: 'pages/a' },
          { key: 'k', file: 'pages/b' },
        ]),
      /duplicate key/,
    );
    assert.throws(
      () =>
        assertUniqueEntries([
          { key: 'A', file: 'pages/A.html' },
          { key: 'a', file: 'pages/a.html' },
        ]),
      /same file/,
    );
  });

  it('resumes after a failure and writes the manifest only once every object is verified', async () => {
    const objects = await realObjects();
    let failing = true;
    serve(objects, {
      getBytes: (o) => (failing && o.key === 'qpJncGe8b' ? o.bytes.subarray(0, 100) : o.bytes),
    });
    const dir = await tempDir();
    const opts = {
      source: new S3ReadOnlyBucket(prod, 'longtweet.io'),
      destination: () => new LocalSnapshot(dir),
      journalPath: path.join(dir, '.progress.jsonl'),
      retries: 2,
      sleep: noSleep,
    };
    const first = await exportSnapshot(opts);
    assert.equal(first.manifest, null);
    assert.deepEqual(
      first.failures.map((f) => f.key),
      ['qpJncGe8b'],
    );
    assert.match(must(first.failures[0]).reason, /read 100 bytes but the listing reported/);
    assert.equal(
      source.commandCalls(GetObjectCommand, { Key: 'qpJncGe8b' }).length,
      3,
      'one try and two retries',
    );
    await assert.rejects(new LocalSnapshot(dir).readManifest(), /incomplete/);

    failing = false;
    source.resetHistory();
    const second = await exportSnapshot(opts);
    assert.ok(second.manifest);
    assert.equal(second.downloaded, 1, 'only the failed object is fetched again');
    assert.equal(must(second.manifest).objectCount, objects.length);
  });

  it('rejects bytes that do not match the MD5 ETag', async () => {
    const objects = await realObjects();
    serve(objects, {
      getBytes: (o) => {
        if (o.key !== 'main.css') return o.bytes;
        const copy = Buffer.from(o.bytes);
        copy.writeUInt8(copy.readUInt8(copy.length - 1) ^ 0xff, copy.length - 1);
        return copy;
      },
    });
    const dir = await tempDir();
    const result = await exportSnapshot({
      source: new S3ReadOnlyBucket(prod, 'longtweet.io'),
      destination: () => new LocalSnapshot(dir),
      journalPath: path.join(dir, '.progress.jsonl'),
      retries: 1,
      sleep: noSleep,
    });
    assert.equal(result.manifest, null);
    assert.deepEqual(result.failures, [
      { key: 'main.css', reason: 'downloaded bytes do not match the object ETag (MD5)' },
    ]);
  });

  it('writes straight into the staging bucket with PutObject only, under snapshots/<takenAt>/', async () => {
    const objects = await realObjects();
    serve(objects);
    stagingMock.on(PutObjectCommand).resolves({});
    const dir = await tempDir();
    const result = await exportSnapshot({
      source: new S3ReadOnlyBucket(prod, 'longtweet.io'),
      destination: () =>
        new S3SnapshotWriter(staging, 'staging-snapshots', 'snapshots/2026-11-29T00-00-00Z/'),
      journalPath: path.join(dir, 'staging.progress.jsonl'),
      now: () => '2026-11-29T00:00:00.000Z',
      sleep: noSleep,
    });
    assert.ok(result.manifest);
    assert.deepEqual(sentCommandNames(stagingMock), ['PutObjectCommand']);
    assert.deepEqual(sentCommandNames(source), ['GetObjectCommand', 'ListObjectsV2Command']);
    const puts = stagingMock.commandCalls(PutObjectCommand).map((c) => c.args[0].input);
    assert.ok(
      puts.every(
        (p) =>
          p.Bucket === 'staging-snapshots' &&
          (p.Key ?? '').startsWith('snapshots/2026-11-29T00-00-00Z/'),
      ),
    );
    assert.equal(puts.length, objects.length + 2);
    assert.deepEqual(
      puts.slice(-2).map((p) => p.Key),
      [
        'snapshots/2026-11-29T00-00-00Z/manifest.json',
        'snapshots/2026-11-29T00-00-00Z/complete.json',
      ],
      'manifest, then the completion marker, last',
    );
    const qp = must(puts.find((p) => (p.Key ?? '').endsWith('pages/qpJncGe8b.html.gz')));
    assert.deepEqual(Buffer.from(qp.Body as Uint8Array), must(objects[0]).bytes);
  });

  it('reads a snapshot back from the staging bucket with GetObject', async () => {
    const objects = await realObjects();
    serve(objects);
    const stored = new Map<string, Buffer>();
    stagingMock.on(PutObjectCommand).callsFake((input: PutObjectCommandInput) => {
      stored.set(input.Key ?? '', Buffer.from(input.Body as Uint8Array));
      return {};
    });
    stagingMock.on(GetObjectCommand).callsFake((input: GetObjectCommandInput) => {
      const b = stored.get(input.Key ?? '');
      if (!b) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' });
      return { Body: body(b) };
    });
    const dir = await tempDir();
    await exportSnapshot({
      source: new S3ReadOnlyBucket(prod, 'longtweet.io'),
      destination: () => new S3SnapshotWriter(staging, 'staging-snapshots', 'snapshots/x/'),
      journalPath: path.join(dir, 'p.jsonl'),
      sleep: noSleep,
    });
    const scan = await scanSnapshot(
      new S3SnapshotReader(staging, 'staging-snapshots', 'snapshots/x/'),
    );
    assert.equal(scan.objects.length, objects.length);
    assert.equal(scan.unreadable.length, 0);
    assert.deepEqual(
      scan.objects
        .filter((o) => o.kind === 'post')
        .map((o) => o.key)
        .sort(),
      ['3hiz8afxa', 'qpJncGe8b'],
    );
  });

  it('reads from a staging copy of the bucket under a prefix, stripping it from keys', async () => {
    serve((await realObjects()).map((o) => ({ ...o, key: `copy/${o.key}` })));
    const dir = await tempDir();
    const result = await exportSnapshot({
      source: new S3ReadOnlyBucket(prod, 'staging-copy'),
      prefix: 'copy/',
      destination: () => new LocalSnapshot(dir),
      journalPath: path.join(dir, '.progress.jsonl'),
      sleep: noSleep,
    });
    assert.deepEqual(
      must(result.manifest)
        .keys.map((k) => k.key)
        .sort(),
      ['3hiz8afxa', 'favicon-16x16.png', 'index.html', 'main.css', 'qpJncGe8b'],
    );
    assert.deepEqual(must(result.manifest).source, {
      type: 's3',
      bucket: 'staging-copy',
      prefix: 'copy/',
    });
  });

  it('gives keys that differ only by case distinct file names', async () => {
    const a = gzipStable('<html>a</html>');
    const b = gzipStable('<html>b</html>');
    serve([
      { key: 'AbCdEfGh1', bytes: a },
      { key: 'abcdefgh1', bytes: b },
    ]);
    const dir = await tempDir();
    const result = await exportSnapshot({
      source: new S3ReadOnlyBucket(prod, 'longtweet.io'),
      destination: () => new LocalSnapshot(dir),
      journalPath: path.join(dir, '.progress.jsonl'),
      sleep: noSleep,
    });
    const files = must(result.manifest).keys.map((k) => k.file.toLowerCase());
    assert.equal(new Set(files).size, 2);
  });

  it('accepts an object that changed during the snapshot and marks it', async () => {
    const objects = await realObjects();
    const newer = gzipStable('<html>edited</html>');
    serve(objects, {
      getBytes: (o) => (o.key === 'main.css' ? newer : o.bytes),
      etag: (o) => `"${md5(o.bytes)}"`,
    });
    // GetObject reports the new object's ETag while the listing had the old one.
    source.on(GetObjectCommand, { Key: 'main.css' }).resolves({
      Body: body(newer),
      ContentLength: newer.length,
      ETag: `"${md5(newer)}"`,
    });
    const dir = await tempDir();
    const result = await exportSnapshot({
      source: new S3ReadOnlyBucket(prod, 'longtweet.io'),
      destination: () => new LocalSnapshot(dir),
      journalPath: path.join(dir, '.progress.jsonl'),
      sleep: noSleep,
    });
    const entry = must(must(result.manifest).keys.find((k) => k.key === 'main.css'));
    assert.equal(entry.changedDuringSnapshot, true);
    assert.equal(entry.size, newer.length);
  });
});

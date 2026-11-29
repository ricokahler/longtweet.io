import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  promises as fsPromises,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  type PathLike,
} from 'node:fs';
import { DeleteObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { mockClient } from 'aws-sdk-client-mock';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { blobContract, kvContract } from '../../../tests/storage-contract';
import { fakeDynamo, fakeS3 } from '../../../tests/aws-fakes';
import { DynamoKeyValueStore, splitKey } from './dynamodb';
import { decodeSegment, encodeSegment, FsBlobStore, FsKeyValueStore } from './fs';
import { MemoryBlobStore, MemoryKeyValueStore } from './memory';
import { S3BlobStore } from './s3';

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'longtweet-storage-'));
  tempDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

kvContract('memory', (clock) => new MemoryKeyValueStore(clock.now));
blobContract('memory', () => new MemoryBlobStore());

kvContract('fs', (clock) => new FsKeyValueStore(tempDir(), clock.now));
blobContract('fs', () => new FsBlobStore(tempDir()));

kvContract(
  'dynamodb (aws-sdk-client-mock)',
  (clock) =>
    new DynamoKeyValueStore({ client: fakeDynamo().client, tableName: 'table', now: clock.now }),
);
blobContract(
  's3 (aws-sdk-client-mock)',
  () => new S3BlobStore({ client: fakeS3('bucket').client, bucket: 'bucket' }),
);

describe('DynamoKeyValueStore', () => {
  it('splits keys at the last slash so list() is one partition', () => {
    expect(splitKey('user-posts/l-abc/Xy12_ab-9')).toEqual({
      pk: 'user-posts/l-abc',
      sk: 'Xy12_ab-9',
    });
    expect(splitKey('users/u1')).toEqual({ pk: 'users', sk: 'u1' });
    expect(splitKey('loose')).toEqual({ pk: '/', sk: 'loose' });
  });

  it('writes the TTL attribute in epoch seconds and reads consistently', async () => {
    const dynamo = fakeDynamo();
    const kv = new DynamoKeyValueStore({ client: dynamo.client, tableName: 'table', now: () => 0 });
    await kv.set('sessions/abc', { userId: 'u1' }, { expiresAt: 90_500 });
    const item = dynamo.items.get('sessions\u0000abc');
    expect(item?.ttl).toEqual({ N: '91' });
    expect(item?.e).toEqual({ N: '90500' });
    await kv.get('sessions/abc');
    const get = dynamo.calls().find((c) => c.command === 'GetItemCommand');
    expect(get?.input).toMatchObject({ TableName: 'table', ConsistentRead: true });
  });

  it('pages through long partitions', async () => {
    const dynamo = fakeDynamo({ pageSize: 2 });
    const kv = new DynamoKeyValueStore({ client: dynamo.client, tableName: 'table' });
    for (let i = 0; i < 7; i++) await kv.set(`user-posts/u1/p${i}`, { i });
    expect(await kv.list('user-posts/u1/')).toHaveLength(7);
    expect(dynamo.calls().filter((c) => c.command === 'QueryCommand')).toHaveLength(4);
  });
});

describe('S3BlobStore', () => {
  it('passes content type and cache control through', async () => {
    const s3 = fakeS3('bucket');
    const blobs = new S3BlobStore({ client: s3.client, bucket: 'bucket' });
    await blobs.put('posts/abc123xyz', '<p>x</p>', {
      contentType: 'text/html; charset=utf-8',
      cacheControl: 'public, max-age=60',
    });
    expect(s3.objects.get('posts/abc123xyz')).toMatchObject({
      contentType: 'text/html; charset=utf-8',
      cacheControl: 'public, max-age=60',
    });
  });

  it('uses PutObject VersionId and DeleteObject with VersionId', async () => {
    const s3 = fakeS3('bucket');
    const blobs = new S3BlobStore({ client: s3.client, bucket: 'bucket' });
    const written = await blobs.writeVersion('posts/abc123xyz', 'x', { ifNoneMatch: '*' });
    expect(written?.versionId).toBe(s3.versions.get('posts/abc123xyz')?.at(-1)?.versionId);
    expect((await blobs.read('posts/abc123xyz'))?.versionId).toBe(written?.versionId);
    await blobs.deleteVersion('posts/abc123xyz', written?.versionId ?? '');
    expect(s3.calls().at(-1)).toEqual({
      command: 'DeleteObjectCommand',
      input: { Bucket: 'bucket', Key: 'posts/abc123xyz', VersionId: written?.versionId },
    });
    expect(s3.versions.has('posts/abc123xyz')).toBe(false);
  });

  it('refuses to name a version when the bucket is not versioned', async () => {
    const s3 = fakeS3('bucket', { versioned: false });
    const blobs = new S3BlobStore({ client: s3.client, bucket: 'bucket' });
    await expect(blobs.writeVersion('posts/abc123xyz', 'x')).rejects.toThrow(/VersionId/);
    // The write itself happened: that is why the caller must treat it as ambiguous.
    expect(s3.objects.has('posts/abc123xyz')).toBe(true);
    // A failed condition is still a clean null, not an error.
    expect(await blobs.writeVersion('posts/abc123xyz', 'y', { ifNoneMatch: '*' })).toBeNull();
    expect((await blobs.read('posts/abc123xyz'))?.versionId).toBeUndefined();
    expect(await blobs.write('posts/abc123xyz', 'z', {})).toBe(true);
  });

  it('treats a missing version as done, and other errors as errors', async () => {
    const client = new S3Client({ region: 'us-east-1' });
    const mock = mockClient(client);
    const blobs = new S3BlobStore({ client, bucket: 'bucket' });
    mock
      .on(DeleteObjectCommand)
      .rejectsOnce(
        Object.assign(new Error('The specified version does not exist.'), {
          name: 'NoSuchVersion',
          $metadata: { httpStatusCode: 404 },
        }),
      )
      .rejectsOnce(
        Object.assign(new Error('Access Denied'), {
          name: 'AccessDenied',
          $metadata: { httpStatusCode: 403 },
        }),
      );
    await expect(blobs.deleteVersion('posts/abc123xyz', 'v1')).resolves.toBeUndefined();
    await expect(blobs.deleteVersion('posts/abc123xyz', 'v1')).rejects.toThrow('Access Denied');
    mock.restore();
  });
});

describe('fs blob versions', () => {
  it('a crash after the version file is written but before the pointer moves leaves the old version current', async () => {
    const root = tempDir();
    const blobs = new FsBlobStore(root);
    const key = 'posts/abc123xyz';
    const v1 = await blobs.writeVersion(key, 'old', { metadata: { 'lt-write-id': 'old' } });
    const before = await blobs.read(key);

    // The pointer is the only file renamed onto "<key>.blob".
    const rename = fsPromises.rename.bind(fsPromises);
    const spy = vi
      .spyOn(fsPromises, 'rename')
      .mockImplementation(async (from: PathLike, to: PathLike) => {
        if (String(to).endsWith('abc123xyz.blob')) throw new Error('power cut');
        await rename(from, to);
      });
    await expect(blobs.writeVersion(key, 'new')).rejects.toThrow('power cut');
    spy.mockRestore();

    // The new version file is on disk, but nothing points at it.
    const files = readdirSync(path.join(root, 'posts')).filter((name) => name.endsWith('.v'));
    expect(files).toHaveLength(2);
    expect(await blobs.read(key)).toEqual(before);
    // After a restart, too.
    expect(await new FsBlobStore(root).read(key)).toEqual(before);
    expect((await blobs.read(key))?.versionId).toBe(v1?.versionId);

    // Later writes and rollbacks never see the orphan.
    const v3 = await blobs.writeVersion(key, 'newer', { ifMatch: before?.etag ?? '' });
    expect(v3).not.toBeNull();
    await blobs.deleteVersion(key, v3?.versionId ?? '');
    expect(await blobs.read(key)).toEqual(before);
    // A delete removes every file of the key, orphans included.
    await blobs.delete(key);
    expect(readdirSync(path.join(root, 'posts'))).toEqual([]);
  });

  it('never rewrites a version file: a new version is a new file', async () => {
    const root = tempDir();
    const blobs = new FsBlobStore(root);
    const key = 'posts/abc123xyz';
    const v1 = await blobs.writeVersion(key, 'one');
    const file = path.join(root, 'posts', `abc123xyz@${v1?.versionId ?? ''}.v`);
    const bytes = readFileSync(file);
    await blobs.writeVersion(key, 'two');
    await blobs.put(key, 'three');
    expect(readFileSync(file)).toEqual(bytes);
    expect(JSON.parse(readFileSync(path.join(root, 'posts', 'abc123xyz.blob'), 'utf8'))).toEqual({
      versions: [v1?.versionId, expect.any(String), expect.any(String)],
    });
  });

  it('keeps version files of different keys apart, whatever the key looks like', async () => {
    const blobs = new FsBlobStore(tempDir());
    await blobs.put('posts/a', 'a');
    await blobs.put('posts/a@x', 'tricky');
    await blobs.put('posts/a.blob', 'also tricky');
    await blobs.delete('posts/a');
    expect(await blobs.get('posts/a')).toBeNull();
    expect(new TextDecoder().decode((await blobs.get('posts/a@x')) ?? undefined)).toBe('tricky');
    expect(new TextDecoder().decode((await blobs.get('posts/a.blob')) ?? undefined)).toBe(
      'also tricky',
    );
  });

  it('ignores version ids it could never have made', async () => {
    const blobs = new FsBlobStore(tempDir());
    await blobs.put('posts/abc123xyz', 'kept');
    await blobs.deleteVersion('posts/abc123xyz', '../../etc/passwd');
    expect(await blobs.get('posts/abc123xyz')).not.toBeNull();
  });

  it('says clearly when a data directory has the old blob layout', async () => {
    const root = tempDir();
    mkdirSync(path.join(root, 'posts'));
    writeFileSync(path.join(root, 'posts', 'abc123xyz.blob'), '<!doctype html>');
    // An old JSON body parses, but is not a version list either.
    mkdirSync(path.join(root, 'content'));
    writeFileSync(path.join(root, 'content', 'abc123xyz.json.blob'), '{"markdown":"x"}');
    await expect(new FsBlobStore(root).get('content/abc123xyz.json')).rejects.toThrow(
      /older version/,
    );
    await expect(new FsBlobStore(root).read('posts/abc123xyz')).rejects.toThrow(/older version/);
  });
});

describe('fs key encoding', () => {
  it('is reversible and safe on case-insensitive file systems', () => {
    for (const segment of ['AbC', 'local:rico', 'über', 'a*b', '..x', 'MiXeD_-9']) {
      const encoded = encodeSegment(segment);
      expect(encoded).not.toMatch(/[A-Z/\\:*]/);
      expect(decodeSegment(encoded)).toBe(segment);
    }
  });
});

describe('fs locking', () => {
  it("makes every writer of a key wait for that key's lock", async () => {
    const root = tempDir();
    const kv = new FsKeyValueStore(root);
    await kv.set('users/u1', { n: 0 });
    const lock = path.join(root, 'users', 'u1.json.lock');
    const v = await kv.getVersioned('users/u1');
    const operations: Array<[string, () => Promise<unknown>]> = [
      ['set', () => kv.set('users/u1', { n: 1 })],
      ['delete', () => kv.delete('users/u1')],
      ['take', () => kv.take('users/u1')],
      ['setIfAbsent', () => kv.setIfAbsent('users/u1', { n: 2 })],
      ['setIfVersion', () => kv.setIfVersion('users/u1', { n: 3 }, v?.version ?? '')],
      ['setIfValue', () => kv.setIfValue('users/u1', { n: 0 }, { n: 4 })],
      ['deleteIfValue', () => kv.deleteIfValue('users/u1', { n: 0 })],
    ];
    for (const [name, operation] of operations) {
      await kv.set('users/u1', { n: 0 });
      mkdirSync(lock);
      let done = false;
      const pending = operation().then(() => (done = true));
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(done, `${name} must wait for the lock`).toBe(false);
      expect(await kv.get('users/u1'), name).toEqual({ n: 0 });
      rmSync(lock, { recursive: true });
      await pending;
      expect(done).toBe(true);
      expect(existsSync(lock)).toBe(false);
    }
  });
});

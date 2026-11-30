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
import { createHash } from 'node:crypto';
import { DynamoDBClient, TransactWriteItemsCommand } from '@aws-sdk/client-dynamodb';
import { DeleteObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { mockClient } from 'aws-sdk-client-mock';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { blobContract, kvContract } from '../../../tests/storage-contract';
import { fakeDynamo, fakeS3 } from '../../../tests/aws-fakes';
import { DynamoKeyValueStore, splitKey } from './dynamodb';
import { createFsStorage, decodeSegment, encodeSegment, FsBlobStore, FsKeyValueStore } from './fs';
import { MemoryBlobStore, MemoryKeyValueStore } from './memory';
import { S3BlobStore } from './s3';
import { getPostContent } from '../posts/store';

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
  // Small pages, so listing a key's versions has to follow the markers.
  () =>
    new S3BlobStore({
      client: fakeS3('bucket', { versionsPageSize: 3 }).client,
      bucket: 'bucket',
    }),
);

// The API's own role: s3:ListBucket only under posts/, content/ and exports/,
// so S3 answers 403 for a missing key and the store has to look closer.
blobContract(
  's3 with s3:ListBucket only for posts/, content/ and exports/',
  () =>
    new S3BlobStore({
      client: fakeS3('bucket', {
        listPrefixes: ['posts/', 'content/', 'exports/'],
        versionsPageSize: 3,
      }).client,
      bucket: 'bucket',
    }),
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

  it('listPage asks for one page only: a Query with Limit and ExclusiveStartKey', async () => {
    const dynamo = fakeDynamo({ pageSize: 1000 });
    const kv = new DynamoKeyValueStore({ client: dynamo.client, tableName: 'table' });
    for (let i = 0; i < 50; i++) await kv.set(`user-posts/u1/p${String(i).padStart(2, '0')}`, {});
    const queries = () => dynamo.calls().filter((c) => c.command === 'QueryCommand');

    const first = await kv.listPage('user-posts/u1/', { limit: 10 });
    expect(first.keys).toHaveLength(10);
    expect(first.next).toBe('user-posts/u1/p09');
    expect(queries()).toHaveLength(1);
    // One more than the page, to know whether another page follows.
    expect(queries()[0]?.input).toMatchObject({ Limit: 11, ConsistentRead: true });
    expect(
      (queries()[0]?.input as { ExclusiveStartKey?: unknown }).ExclusiveStartKey,
    ).toBeUndefined();

    const second = await kv.listPage('user-posts/u1/', { limit: 10, after: first.next });
    expect(second.keys[0]).toBe('user-posts/u1/p10');
    expect(queries()).toHaveLength(2);
    expect(queries()[1]?.input).toMatchObject({
      Limit: 11,
      ExclusiveStartKey: { pk: { S: 'user-posts/u1' }, sk: { S: 'p09' } },
    });
  });

  it('transact sends one TransactWriteItems with Put, Delete and ConditionCheck items', async () => {
    const dynamo = fakeDynamo();
    const kv = new DynamoKeyValueStore({
      client: dynamo.client,
      tableName: 'table',
      now: () => 5000,
    });
    await kv.set('users/u1', { n: 1 });
    await kv.set('locks/migration', { token: 't1' });
    await kv.set('index/old', 'x');
    expect(
      await kv.transact(
        [
          { put: 'users/u1', ifValue: { n: 1 }, value: { n: 2 } },
          { put: 'handles/h', ifAbsent: true, value: 'u1', expiresAt: 90_500 },
          { delete: 'index/old', ifValue: 'x' },
        ],
        [{ key: 'locks/migration', equals: { token: 't1' } }],
      ),
    ).toEqual({ ok: true });
    const call = dynamo.calls().find((c) => c.command === 'TransactWriteItemsCommand');
    const items = (call?.input as { TransactItems: Array<Record<string, Record<string, unknown>>> })
      .TransactItems;
    expect(items.map((item) => Object.keys(item)[0])).toEqual([
      'Put',
      'Put',
      'Delete',
      'ConditionCheck',
    ]);
    expect(items[0]?.Put).toMatchObject({
      TableName: 'table',
      ConditionExpression: '#v = :expected AND (attribute_not_exists(#e) OR #e > :now)',
      ExpressionAttributeValues: { ':expected': { S: '{"n":1}' }, ':now': { N: '5000' } },
    });
    expect(items[1]?.Put).toMatchObject({
      ConditionExpression: 'attribute_not_exists(pk) OR #e <= :now',
      Item: { pk: { S: 'handles' }, sk: { S: 'h' }, e: { N: '90500' }, ttl: { N: '91' } },
    });
    expect(items[3]?.ConditionCheck).toMatchObject({
      Key: { pk: { S: 'locks' }, sk: { S: 'migration' } },
      ExpressionAttributeValues: { ':expected': { S: '{"token":"t1"}' } },
    });
  });

  it('transact reads which item failed from the cancellation reasons, and retries conflicts', async () => {
    const client = new DynamoDBClient({ region: 'us-east-1' });
    const mock = mockClient(client);
    const cancelled = (codes: string[]) =>
      Object.assign(new Error('Transaction cancelled'), {
        name: 'TransactionCanceledException',
        CancellationReasons: codes.map((Code) => ({ Code })),
        $metadata: {},
      });
    mock
      .on(TransactWriteItemsCommand)
      .rejectsOnce(cancelled(['None', 'None', 'ConditionalCheckFailed']))
      .rejectsOnce(cancelled(['None', 'ConditionalCheckFailed', 'ConditionalCheckFailed']))
      .rejectsOnce(cancelled(['TransactionConflict', 'None', 'None']))
      .resolvesOnce({})
      .rejects(cancelled(['TransactionConflict', 'None', 'None']));
    const kv = new DynamoKeyValueStore({ client, tableName: 'table' });
    const ops = [
      { put: 'a/1', value: 1 },
      { put: 'a/2', value: 2, ifAbsent: true as const },
    ];
    const conditions = [{ key: 'locks/x', equals: 'token' }];
    expect(await kv.transact(ops, conditions)).toEqual({
      ok: false,
      reason: 'condition',
      index: 0,
    });
    expect(await kv.transact(ops, conditions)).toEqual({ ok: false, reason: 'op', index: 1 });
    // A conflict with another transaction wrote nothing: tried again, then ok.
    expect(await kv.transact(ops, conditions)).toEqual({ ok: true });
    // Conflicts that do not go away are an error, not a "condition failed".
    await expect(kv.transact(ops, conditions)).rejects.toMatchObject({
      name: 'TransactionCanceledException',
    });
    expect(mock.commandCalls(TransactWriteItemsCommand).length).toBe(8);
    mock.restore();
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

  it('lists versions with ListObjectVersions and one HeadObject per version', async () => {
    const s3 = fakeS3('bucket', { versionsPageSize: 2 });
    const blobs = new S3BlobStore({ client: s3.client, bucket: 'bucket' });
    for (let i = 0; i < 3; i++) {
      await blobs.writeVersion('posts/abc123xyz', `v${i}`, { metadata: { n: String(i) } });
    }
    // Plenty of other keys that share the prefix.
    for (let i = 0; i < 9; i++) await blobs.put(`posts/abc123xyzlonger${i}`, 'x');
    await blobs.delete('posts/abc123xyz');
    const before = s3.calls().length;
    const listed = await blobs.listVersions('posts/abc123xyz');
    // The delete marker on top is not a version, and makes none current.
    expect(listed.map((version) => [version.metadata.n, version.current])).toEqual([
      ['2', false],
      ['1', false],
      ['0', false],
    ]);
    const calls = s3.calls().slice(before);
    // Four entries of this key, two per page; the third page shows another
    // key, and the listing stops there instead of reading the other nine.
    expect(calls.filter((call) => call.command === 'ListObjectVersionsCommand')).toHaveLength(3);
    expect(calls[0]?.input).toEqual({
      Bucket: 'bucket',
      Prefix: 'posts/abc123xyz',
      KeyMarker: undefined,
      VersionIdMarker: undefined,
    });
    expect(
      calls
        .filter((call) => call.command === 'HeadObjectCommand')
        .map((call) => (call.input as { Key: string; VersionId: string }).VersionId),
    ).toEqual(listed.map((version) => version.versionId));
    expect(await blobs.listVersions('posts/missing00')).toEqual([]);
  });

  it('takes only a 404 for "missing": without s3:ListBucket a missing key is an error, not null', async () => {
    // With s3:ListBucket (what the API's role has), S3 says 404 and the store says null.
    const allowed = fakeS3('bucket');
    const withList = new S3BlobStore({ client: allowed.client, bucket: 'bucket' });
    expect(await withList.get('posts/missing00')).toBeNull();
    expect(await withList.read('posts/missing00')).toBeNull();

    // Without it S3 says 403 for the same request. That must stay an error:
    // read as "missing", it would let "is the object gone?" pass by mistake.
    const denied = fakeS3('bucket', { listBucket: false });
    const withoutList = new S3BlobStore({ client: denied.client, bucket: 'bucket' });
    await expect(withoutList.get('posts/missing00')).rejects.toMatchObject({
      name: 'AccessDenied',
    });
    await withoutList.put('posts/abc123xyz', 'there');
    expect(await withoutList.get('posts/abc123xyz')).not.toBeNull();
  });

  it('tells a missing key from a forbidden one by listing exactly that key', async () => {
    const s3 = fakeS3('bucket', { listPrefixes: ['posts/', 'content/', 'exports/'] });
    const blobs = new S3BlobStore({ client: s3.client, bucket: 'bucket' });
    await blobs.put('posts/abc123xyzlonger', 'a longer key that shares the prefix');
    const before = s3.calls().length;
    expect(await blobs.get('posts/abc123xyz')).toBeNull();
    // A GET that S3 refused with 403, then one exact-key listing.
    expect(s3.calls().slice(before)).toEqual([
      { command: 'GetObjectCommand', input: { Bucket: 'bucket', Key: 'posts/abc123xyz' } },
      {
        command: 'ListObjectsV2Command',
        input: { Bucket: 'bucket', Prefix: 'posts/abc123xyz', MaxKeys: 1 },
      },
    ]);
    // Conditional writes and deletes on a missing key are plain "no".
    expect(await blobs.write('posts/abc123xyz', 'x', { ifMatch: '"nope"' })).toBe(false);
    expect(await blobs.deleteIfMatch('posts/abc123xyz', '"nope"')).toBe(false);
    // Outside the listed prefixes the listing is refused too: that stays an error.
    await expect(blobs.get('app/index.html')).rejects.toMatchObject({ name: 'AccessDenied' });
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
});

describe('fs blobs written by earlier layouts', () => {
  // The two layouts this adapter used before versions: the bytes themselves
  // in <key>.blob, first alone, later with a <key>.blob.meta sidecar.
  function writeOldLayout(
    root: string,
    key: string,
    body: string | Uint8Array,
    sidecar?: { contentType?: string; cacheControl?: string; metadata?: Record<string, string> },
  ): string {
    const segments = key.split('/').map(encodeSegment);
    const file = `${path.join(root, ...segments)}.blob`;
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, body);
    if (sidecar) writeFileSync(`${file}.meta`, JSON.stringify(sidecar));
    return file;
  }
  const text = (bytes: Uint8Array | null | undefined) =>
    bytes ? new TextDecoder().decode(bytes) : null;
  const HTML = '<!doctype html><title>Old post</title><p>héllo</p>';
  const BODY = JSON.stringify({ markdown: 'Old **post**' });

  it('reads them: body, ETag, content type, cache control and metadata', async () => {
    const root = tempDir();
    writeOldLayout(root, 'posts/AbC123xyz', HTML, {
      contentType: 'text/html; charset=utf-8',
      cacheControl: 'public, max-age=0, must-revalidate, s-maxage=31536000',
      metadata: { 'lt-write-id': 'w-old' },
    });
    writeOldLayout(root, 'content/AbC123xyz.json', BODY, {
      contentType: 'application/json; charset=utf-8',
      metadata: {},
    });
    // The first layout: no sidecar at all.
    writeOldLayout(root, 'posts/plain0000', 'just bytes');
    const zip = new Uint8Array([0x50, 0x4b, 3, 4, 0, 255, 10, 13]);
    writeOldLayout(root, 'exports/archive00.zip', zip);

    const blobs = new FsBlobStore(root);
    const page = await blobs.read('posts/AbC123xyz');
    expect(text(page?.body)).toBe(HTML);
    expect(page).toMatchObject({
      etag: `"${createHash('md5').update(HTML).digest('hex')}"`,
      contentType: 'text/html; charset=utf-8',
      cacheControl: 'public, max-age=0, must-revalidate, s-maxage=31536000',
      metadata: { 'lt-write-id': 'w-old' },
    });
    expect(page?.versionId).toEqual(expect.any(String));
    expect(text(await blobs.get('content/AbC123xyz.json'))).toBe(BODY);
    expect((await blobs.read('content/AbC123xyz.json'))?.contentType).toBe(
      'application/json; charset=utf-8',
    );
    const plain = await blobs.read('posts/plain0000');
    expect(text(plain?.body)).toBe('just bytes');
    expect(plain?.metadata).toEqual({});
    expect(plain?.contentType).toBeUndefined();
    expect(await blobs.get('exports/archive00.zip')).toEqual(zip);
    expect(await blobs.get('posts/missing00')).toBeNull();
  });

  it('converts a key in place the first time it is used, and keeps reading it afterwards', async () => {
    const root = tempDir();
    const file = writeOldLayout(root, 'posts/abc123xyz', HTML, { contentType: 'text/html' });
    const blobs = new FsBlobStore(root);
    const first = await blobs.read('posts/abc123xyz');

    // Now in the current layout: a pointer, one version file, no sidecar.
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ versions: [first?.versionId] });
    expect(readdirSync(path.dirname(file)).sort()).toEqual([
      'abc123xyz.blob',
      `abc123xyz@${first?.versionId ?? ''}.v`,
    ]);
    // The same answer again, from this store and from a new one.
    expect(await blobs.read('posts/abc123xyz')).toEqual(first);
    expect(await new FsBlobStore(root).read('posts/abc123xyz')).toEqual(first);
    expect(await blobs.listVersions('posts/abc123xyz')).toEqual([
      { versionId: first?.versionId, current: true, metadata: {} },
    ]);
  });

  it('every operation works on a key that is still in an earlier layout', async () => {
    const etag = `"${createHash('md5').update(HTML).digest('hex')}"`;
    const fresh = () => {
      const root = tempDir();
      writeOldLayout(root, 'posts/abc123xyz', HTML, { metadata: { 'lt-write-id': 'old' } });
      return { root, blobs: new FsBlobStore(root) };
    };

    // Conditional writes see the old blob as the current object.
    let { blobs } = fresh();
    expect(await blobs.putIfAbsent('posts/abc123xyz', 'new')).toBe(false);
    expect(await blobs.write('posts/abc123xyz', 'new', { ifMatch: '"nope"' })).toBe(false);
    expect(text(await blobs.get('posts/abc123xyz'))).toBe(HTML);
    ({ blobs } = fresh());
    expect(await blobs.write('posts/abc123xyz', 'new', { ifMatch: etag })).toBe(true);
    expect(text(await blobs.get('posts/abc123xyz'))).toBe('new');

    // A plain overwrite keeps the old blob as the previous version.
    ({ blobs } = fresh());
    await blobs.put('posts/abc123xyz', 'newer');
    expect(await blobs.listVersions('posts/abc123xyz')).toMatchObject([
      { current: true, metadata: {} },
      { current: false, metadata: { 'lt-write-id': 'old' } },
    ]);

    // A versioned write can be rolled back to the old blob.
    ({ blobs } = fresh());
    const written = await blobs.writeVersion('posts/abc123xyz', 'migrated');
    await blobs.deleteVersion('posts/abc123xyz', written?.versionId ?? '');
    const back = await blobs.read('posts/abc123xyz');
    expect(text(back?.body)).toBe(HTML);
    expect(back?.metadata).toEqual({ 'lt-write-id': 'old' });

    // Conditional and plain deletes remove every file of the key.
    let root: string;
    ({ root, blobs } = fresh());
    expect(await blobs.deleteIfMatch('posts/abc123xyz', '"nope"')).toBe(false);
    expect(await blobs.deleteIfMatch('posts/abc123xyz', etag)).toBe(true);
    expect(readdirSync(path.join(root, 'posts'))).toEqual([]);
    ({ root, blobs } = fresh());
    await blobs.delete('posts/abc123xyz');
    expect(await blobs.get('posts/abc123xyz')).toBeNull();
    expect(readdirSync(path.join(root, 'posts'))).toEqual([]);
  });

  it('a conversion that is interrupted leaves the old blob intact and is done again', async () => {
    const root = tempDir();
    const file = writeOldLayout(root, 'posts/abc123xyz', HTML, { contentType: 'text/html' });
    const rename = fsPromises.rename.bind(fsPromises);
    const spy = vi
      .spyOn(fsPromises, 'rename')
      .mockImplementation(async (from: PathLike, to: PathLike) => {
        if (String(to) === file) throw new Error('power cut');
        await rename(from, to);
      });
    await expect(new FsBlobStore(root).read('posts/abc123xyz')).rejects.toThrow('power cut');
    spy.mockRestore();
    // The bytes and the sidecar are as they were.
    expect(readFileSync(file, 'utf8')).toBe(HTML);
    expect(existsSync(`${file}.meta`)).toBe(true);

    const blobs = new FsBlobStore(root);
    const object = await blobs.read('posts/abc123xyz');
    expect(text(object?.body)).toBe(HTML);
    expect(object?.contentType).toBe('text/html');
    expect(await blobs.listVersions('posts/abc123xyz')).toHaveLength(1);
    // What the interrupted attempt left behind goes with the key.
    await blobs.delete('posts/abc123xyz');
    expect(readdirSync(path.join(root, 'posts'))).toEqual([]);
  });

  it('converts once when several readers arrive together', async () => {
    const root = tempDir();
    writeOldLayout(root, 'posts/abc123xyz', HTML);
    const blobs = new FsBlobStore(root);
    const results = await Promise.all(
      Array.from({ length: 6 }, () => blobs.read('posts/abc123xyz')),
    );
    expect(new Set(results.map((object) => object?.versionId)).size).toBe(1);
    expect(results.every((object) => text(object?.body) === HTML)).toBe(true);
    expect(await blobs.listVersions('posts/abc123xyz')).toHaveLength(1);
  });

  it('serves a whole data directory from an earlier version: posts stay readable', async () => {
    const root = tempDir();
    writeOldLayout(path.join(root, 'blobs'), 'content/abc123xyz.json', BODY, {
      contentType: 'application/json; charset=utf-8',
    });
    writeOldLayout(path.join(root, 'blobs'), 'posts/abc123xyz', HTML, {
      contentType: 'text/html; charset=utf-8',
    });
    const storage = createFsStorage(root);
    expect(await getPostContent(storage.blobs, 'abc123xyz')).toEqual({ markdown: 'Old **post**' });
    expect(text(await storage.blobs.get('posts/abc123xyz'))).toBe(HTML);
  });
});

describe('fs transactions survive a crash at any step', () => {
  const OPS = (version: number) =>
    [
      { put: 'users/u1', ifValue: { n: 1 }, value: { n: 2, v: version } },
      { put: 'handles/new', ifAbsent: true as const, value: { userId: 'u1' } },
      { delete: 'index/old', ifValue: { userId: 'u1' } },
    ] as const;
  const BEFORE = [{ n: 1 }, null, { userId: 'u1' }];
  const AFTER = [{ n: 2, v: 1 }, { userId: 'u1' }, null];
  const read = (kv: FsKeyValueStore) =>
    Promise.all(['users/u1', 'handles/new', 'index/old'].map((key) => kv.get(key)));

  async function fresh(): Promise<{ root: string; kv: FsKeyValueStore }> {
    const root = tempDir();
    const kv = new FsKeyValueStore(root);
    await kv.set('users/u1', { n: 1 });
    await kv.set('index/old', { userId: 'u1' });
    await kv.set('locks/run', { token: 't1' });
    return { root, kv };
  }

  /** Every file write, rename and removal a transaction makes (lock directories aside). */
  function countSteps() {
    const steps: string[] = [];
    let failAt = -1;
    const wrap = <K extends 'writeFile' | 'rename' | 'rm'>(name: K) => {
      const original = fsPromises[name].bind(fsPromises) as (...args: unknown[]) => Promise<void>;
      return vi.spyOn(fsPromises, name).mockImplementation((async (...args: unknown[]) => {
        const target = String(args[name === 'rename' ? 1 : 0]);
        if (!target.endsWith('.lock')) {
          steps.push(`${name} ${path.basename(target)}`);
          if (steps.length === failAt) throw new Error(`crash at step ${failAt}`);
        }
        return original(...args);
      }) as never);
    };
    const spies = [wrap('writeFile'), wrap('rename'), wrap('rm')];
    return {
      steps,
      failAt: (step: number) => {
        failAt = step;
        steps.length = 0;
      },
      restore: () => spies.forEach((spy) => spy.mockRestore()),
    };
  }

  it('shows all of it or none of it to readers and writers after a crash at any step', async () => {
    // A clean run, to count the steps.
    const counting = await fresh();
    const counter = countSteps();
    expect(
      await counting.kv.transact([...OPS(1)], [{ key: 'locks/run', equals: { token: 't1' } }]),
    ).toEqual({ ok: true });
    counter.restore();
    const total = counter.steps.length;
    expect(total).toBeGreaterThan(5);

    const outcomes = new Set<string>();
    for (let step = 1; step <= total; step++) {
      const { root, kv } = await fresh();
      const crash = countSteps();
      crash.failAt(step);
      const attempt = kv
        .transact([...OPS(1)], [{ key: 'locks/run', equals: { token: 't1' } }])
        .then(
          () => 'returned',
          (error: unknown) => (error instanceof Error ? error.message : 'error'),
        );
      const settled = await attempt;
      crash.restore();
      expect(settled === 'returned' || settled === `crash at step ${step}`, settled).toBe(true);

      // Reopened (a new process): every key shows the state before, or every
      // key the state after, and listings agree with reads. Never a mix.
      const reader = new FsKeyValueStore(root);
      const listed = {
        handles: await reader.list('handles/'),
        index: await reader.list('index/'),
        page: await reader.listPage('handles/', { limit: 10 }),
      };
      const seen = await read(reader);
      const state = JSON.stringify(seen) === JSON.stringify(AFTER) ? 'after' : 'before';
      expect(seen, `crash at step ${step} of ${total}`).toEqual(state === 'after' ? AFTER : BEFORE);
      expect(listed, `crash at step ${step}`).toEqual(
        state === 'after'
          ? { handles: ['handles/new'], index: [], page: { keys: ['handles/new'], next: null } }
          : { handles: [], index: ['index/old'], page: { keys: [], next: null } },
      );
      outcomes.add(state);
      // The store that crashed recovers the same way before its next operation.
      expect(await read(kv)).toEqual(seen);
      // Writers work on every key afterwards, and nothing of the crash is left.
      await reader.set('users/u1', { n: 9 });
      await reader.delete('handles/new');
      await reader.set('index/old', { userId: 'u2' });
      expect(await read(reader)).toEqual([{ n: 9 }, null, { userId: 'u2' }]);
      const leftovers = (dir: string): string[] =>
        readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
          entry.isDirectory()
            ? leftovers(path.join(dir, entry.name))
            : /\.(tx|staged|intent|tmp)$/.test(entry.name)
              ? [path.join(dir, entry.name)]
              : [],
        );
      // Nothing of the crash is left once the store was opened.
      expect(leftovers(root), `step ${step}`).toEqual([]);
    }
    // Early crashes leave nothing done, late ones everything.
    expect([...outcomes].sort()).toEqual(['after', 'before']);
  });

  /** Crashes the transaction right after the given file is renamed into place. */
  async function crashAfterRename(kv: FsKeyValueStore, target: RegExp) {
    const rename = fsPromises.rename.bind(fsPromises);
    const spy = vi
      .spyOn(fsPromises, 'rename')
      .mockImplementation(async (from: PathLike, to: PathLike) => {
        await rename(from, to);
        if (String(from).endsWith('.staged') && target.test(String(to))) {
          throw new Error('crash');
        }
      });
    await expect(kv.transact([...OPS(1)])).rejects.toThrow('crash');
    spy.mockRestore();
  }

  it('finishes a committed transaction at open, before the first operation, whatever it is', async () => {
    // The reviewer's case: committed, one key applied, the crash comes
    // before the others. The first thing the reopened store does is touch
    // an unrelated key; then it lists and reads the involved ones.
    const { root, kv } = await fresh();
    await crashAfterRename(kv, /u1\.json$/);
    const reopened = new FsKeyValueStore(root);
    await reopened.set('other/x', { unrelated: true });
    expect(await reopened.list('handles/')).toEqual(['handles/new']);
    expect(await reopened.list('index/')).toEqual([]);
    expect(await read(reopened)).toEqual(AFTER);
    expect(readdirSync(path.join(root, '@tx'))).toEqual([]);
  });

  it('a failed transaction in one store object makes the next operation of any other recover first', async () => {
    // Two store objects on one directory, both already in use.
    const { root, kv: first } = await fresh();
    const second = new FsKeyValueStore(root);
    expect(await second.get('users/u1')).toEqual({ n: 1 });

    // The first one fails midway through applying a committed transaction.
    await crashAfterRename(first, /u1\.json$/);

    // The second one never sees half of it: its next operation, a listing,
    // runs recovery first.
    expect(await second.list('handles/')).toEqual(['handles/new']);
    expect(await second.list('index/')).toEqual([]);
    // And what it writes now is final: no later recovery replays the
    // transaction over it.
    await second.set('handles/new', { userId: 'someone-else' });
    await second.set('users/u1', { n: 42 });
    expect(await first.get('handles/new')).toEqual({ userId: 'someone-else' });
    const reopened = new FsKeyValueStore(root);
    expect(await read(reopened)).toEqual([{ n: 42 }, { userId: 'someone-else' }, null]);
    expect(readdirSync(path.join(root, '@tx'))).toEqual([]);
  });

  it('never lists a key that exists only as a staged value of an unfinished transaction', async () => {
    // handles/new is new: before the commit point it is nothing but a staged file.
    const { root, kv } = await fresh();
    const writeFile = fsPromises.writeFile.bind(fsPromises);
    const spy = vi.spyOn(fsPromises, 'writeFile').mockImplementation((async (
      ...args: Parameters<typeof writeFile>
    ) => {
      // The intent's temp file: the write that would commit.
      if (typeof args[0] === 'string' && args[0].includes('.intent.')) {
        throw new Error('crash before commit');
      }
      return writeFile(...args);
    }) as typeof writeFile);
    await expect(kv.transact([...OPS(1)])).rejects.toThrow('crash before commit');
    spy.mockRestore();
    const staged = readdirSync(path.join(root, 'handles'));
    expect(staged.some((name) => name.endsWith('.staged'))).toBe(true);
    const reopened = new FsKeyValueStore(root);
    expect(await reopened.list('handles/')).toEqual([]);
    expect(await reopened.listPage('handles/', { limit: 5 })).toEqual({ keys: [], next: null });
    expect(await read(reopened)).toEqual(BEFORE);
    expect(readdirSync(path.join(root, 'handles'))).toEqual([]);
  });

  it('a reader never sees a transaction half applied while it runs', async () => {
    const { kv, root } = await fresh();
    const other = new FsKeyValueStore(root);
    // Pause the transaction right after its first key was renamed into place.
    let reached: () => void = () => undefined;
    let release: () => void = () => undefined;
    const paused = new Promise<void>((resolve) => (reached = resolve));
    const resume = new Promise<void>((resolve) => (release = resolve));
    const rename = fsPromises.rename.bind(fsPromises);
    const spy = vi
      .spyOn(fsPromises, 'rename')
      .mockImplementation(async (from: PathLike, to: PathLike) => {
        await rename(from, to);
        if (String(from).endsWith('.staged') && String(to).endsWith('u1.json')) {
          reached();
          await resume;
        }
      });
    const running = kv.transact([...OPS(1)]);
    await paused;
    // The first key is already in place on disk; a reader waits instead of seeing it alone.
    let readerDone = false;
    const reading = read(other).then((values) => {
      readerDone = true;
      return values;
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(readerDone).toBe(false);
    release();
    expect(await running).toEqual({ ok: true });
    expect(await reading).toEqual(AFTER);
    spy.mockRestore();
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

describe('fs: one queue per data directory', () => {
  it('runs every operation alone, in order, across every store object on the directory', async () => {
    const root = tempDir();
    const first = new FsKeyValueStore(root);
    const second = new FsKeyValueStore(root);
    await first.set('users/u1', { n: 0 });
    // Hold up one read of the first store.
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    const readFile = fsPromises.readFile.bind(fsPromises);
    let holding = true;
    const spy = vi
      .spyOn(fsPromises, 'readFile')
      .mockImplementation(async (...args: Parameters<typeof readFile>) => {
        if (holding && typeof args[0] === 'string' && args[0].endsWith('u1.json')) {
          holding = false;
          await held;
        }
        return readFile(...args);
      });
    const order: string[] = [];
    const reading = first
      .get('users/u1')
      .then((value) => order.push(`get ${JSON.stringify(value)}`));
    // Every later operation, of either store, on any key, waits its turn.
    const writing = second.set('users/u1', { n: 1 }).then(() => order.push('set'));
    const other = second.set('users/u2', { n: 2 }).then(() => order.push('other key'));
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(order).toEqual([]);
    release();
    await Promise.all([reading, writing, other]);
    expect(order).toEqual(['get {"n":0}', 'set', 'other key']);
    spy.mockRestore();
  });

  it('cleans up what earlier versions of this adapter left (lock directories, markers) when opened', async () => {
    const root = tempDir();
    mkdirSync(path.join(root, 'users', 'u1.json.lock'), { recursive: true });
    writeFileSync(path.join(root, 'users', 'u1.json.tx'), '0123456789abcdef01234567');
    writeFileSync(path.join(root, 'users', 'u1.json.0123456789abcdef01234567.staged'), '{}');
    writeFileSync(path.join(root, 'users', 'u2.json.a1b2c3d4e5f6.tmp'), '{}');
    const kv = new FsKeyValueStore(root);
    expect(await kv.list('users/')).toEqual([]);
    expect(readdirSync(path.join(root, 'users'))).toEqual([]);
  });
});

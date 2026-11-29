import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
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

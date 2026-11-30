import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { AdapterMigrationStore } from '../../../scripts/migration/load/store';
import { fakeDynamo, fakeS3 } from '../../../tests/aws-fakes';
import type { PostRecord, UserRecord } from '../../shared/types';
import { DynamoKeyValueStore } from '../adapters/dynamodb';
import { createFsStorage } from '../adapters/fs';
import { createMemoryStorage } from '../adapters/memory';
import { S3BlobStore } from '../adapters/s3';
import type { Storage } from '../adapters/types';
import { noopInvalidator } from '../cdn';
import { deletePost, postRecordKey, publishPost } from '../posts/store';
import { backfillContentStats } from './backfill';
import { readContentStats } from './content';

const site = { siteName: 'Long Tweet', siteUrl: 'https://longtweet.example' };
const now = Date.parse('2026-11-30T12:30:00Z');
const clock = () => now;
const createPost = (index: number, authorId: string, lang = 'en', offset = 0): PostRecord => ({
  id: `test${String(index).padStart(5, '0')}`,
  authorId,
  authorHandle: 'example',
  provider: 'local',
  title: 'Synthetic post',
  excerpt: 'Body',
  uiLocale: 'en',
  lang,
  createdAt: new Date(now - offset * 86_400_000).toISOString(),
});

it.each(['memory', 'fs', 'dynamo'] as const)(
  '%s counts concurrent publishes and retirements once, and backfills existing records',
  async (adapter) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'longtweet-admin-'));
    try {
      let storage: Storage;
      if (adapter === 'fs') storage = createFsStorage(dir);
      else if (adapter === 'memory') storage = createMemoryStorage(clock);
      else {
        const dynamo = fakeDynamo();
        const s3 = fakeS3('example-bucket');
        storage = {
          kv: new DynamoKeyValueStore({
            client: dynamo.client,
            tableName: 'example-table',
            now: clock,
          }),
          blobs: new S3BlobStore({ client: s3.client, bucket: 'example-bucket' }),
        };
      }
      const { kv } = storage;
      const first = Array.from({ length: 12 }, (_, index) =>
        createPost(index, index < 8 ? 'local-a' : 'local-b'),
      );
      const outcomes = await Promise.all(
        first.map((post) => publishPost(storage, site, post, { markdown: 'Body' }, { now: clock })),
      );
      expect(outcomes.every(({ created }) => created)).toBe(true);
      const listed = await readContentStats(kv, now);
      expect(listed).toMatchObject({
        posts: 12,
        deletions: 0,
        languages: [{ tag: 'en', posts: 12 }],
      });
      for (const period of Object.values(listed.activity)) {
        expect(period.at(-1)).toMatchObject({ posts: 12, authors: 2 });
      }

      const migrated = createPost(100, 'x-legacy-test', 'fr', 1);
      await kv.set(postRecordKey(migrated.id), migrated);
      const local: UserRecord = {
        id: 'local-a',
        handle: 'local',
        provider: 'local',
        providerId: 'synthetic',
        createdAt: new Date(now).toISOString(),
      };
      await kv.set(`users/${local.id}`, local);
      await kv.set('users/x-legacy-test', { ...local, id: 'x-legacy-test', provider: 'x' });
      await Promise.all([backfillContentStats(kv), backfillContentStats(kv)]);
      const afterBackfill = await readContentStats(kv, now);
      expect(afterBackfill).toMatchObject({
        posts: 13,
        accounts: { local: 1, x: 1 },
        languages: [
          { tag: 'en', posts: 12 },
          { tag: 'fr', posts: 1 },
        ],
      });
      expect(afterBackfill.activity.days.at(-2)).toMatchObject({ posts: 1, authors: 1 });
      expect(afterBackfill.activity.weeks.at(-2)).toMatchObject({ posts: 1, authors: 1 });
      expect(afterBackfill.activity.months.at(-1)).toMatchObject({ posts: 13, authors: 3 });

      const stores = { ...storage, cdn: noopInvalidator };
      const firstPost = first[0];
      if (!firstPost) throw new Error('No synthetic post');
      await Promise.all([
        ...first.slice(0, 8).map((post) => deletePost(stores, post)),
        deletePost(stores, firstPost),
        deletePost(stores, migrated),
      ]);
      const remaining = await readContentStats(kv, now);
      expect(remaining).toMatchObject({
        posts: 4,
        deletions: 9,
        languages: [{ tag: 'en', posts: 4 }],
      });
      expect(remaining.activity.days.at(-1)).toMatchObject({ posts: 4, authors: 1 });
      expect(remaining.activity.weeks.at(-2)).toMatchObject({ posts: 0, authors: 0 });

      // Rollback uses the original source values, even after a backfill.
      const migration = new AdapterMigrationStore('memory', storage);
      const previous = first.at(-1);
      if (!previous) throw new Error('No synthetic post to roll back');
      const key = postRecordKey(previous.id);
      const record = await kv.get<PostRecord>(key);
      expect(await migration.kvDeleteIf(key, record)).toBe(true);
      expect(await migration.kvDeleteIf(`users/${local.id}`, local)).toBe(true);
      expect(await readContentStats(kv, now)).toMatchObject({
        posts: 3,
        deletions: 9,
        accounts: { local: 0, x: 1 },
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  20_000,
);

import { fileURLToPath } from 'node:url';
import {
  BeginTransactionCommand,
  CommitTransactionCommand,
  ExecuteStatementCommand,
  RDSDataClient,
  RollbackTransactionCommand,
} from '@aws-sdk/client-rds-data';
import { SendMessageBatchCommand, SQSClient } from '@aws-sdk/client-sqs';
import { PGlite } from '@electric-sql/pglite';
import type { DynamoDBRecord, SQSEvent } from 'aws-lambda';
import { mockClient } from 'aws-sdk-client-mock';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createMemoryStorage } from '../adapters/memory';
import { backfillContentEvents } from '../admin/backfill';
import { createAdminApp } from '../admin/routes';
import { ADMIN_KEY, createAdminSession } from '../admin/sessions';
import { createApp } from '../app';
import { noopInvalidator } from '../cdn';
import { DEFAULT_LIMITS } from '../config';
import { MemoryRateLimiter } from '../rate-limit';
import { pageKey } from '../../shared/constants';
import type { SessionResponse } from '../../shared/types';
import { readPostgresContent } from './content';
import { DataApi, OWNER_DATABASE } from './data';
import { streamEvents } from './events';
import { ingestHandler } from './ingest';
import { migrate, readMigrations } from './migrate';
import { PostgresOwnerStore } from './owner-store';
import { enqueueContent } from './queue';

const clock = () => Date.parse('2026-11-30T12:30:00Z');
const origin = 'https://longtweet.example';
const pg = new PGlite();
const client = new RDSDataClient({ region: 'us-east-1' });
const sdk = mockClient(client);
const db = new DataApi(client, {
  resourceArn: 'example-cluster',
  secretArn: 'example-secret',
  database: OWNER_DATABASE,
});
const files = await readMigrations(fileURLToPath(new URL('./migrations', import.meta.url)));
let available = true;

beforeAll(async () => {
  sdk.on(ExecuteStatementCommand).callsFake(async (input: ExecuteStatementCommand['input']) => {
    if (!available)
      throw Object.assign(new Error('Database unavailable'), { name: 'DatabaseResumingException' });
    const values = new Map(
      input.parameters?.map(({ name, value }) => [name, value?.stringValue ?? value?.longValue]),
    );
    const names: string[] = [];
    const sql = input.sql?.replace(/(?<!:):([a-z_][a-z_0-9]*)/g, (match, name: string) => {
      if (!values.has(name)) return match;
      if (!names.includes(name)) names.push(name);
      return `$${names.indexOf(name) + 1}`;
    });
    if (!sql) throw new Error('Missing SQL');
    const result = await pg.query<Record<string, unknown>>(
      sql,
      names.map((name) => values.get(name)),
    );
    return {
      records: result.rows.map((row) =>
        Object.values(row).map((value) =>
          value === null
            ? { isNull: true }
            : { stringValue: typeof value === 'string' ? value : JSON.stringify(value) },
        ),
      ),
    };
  });
  sdk.on(BeginTransactionCommand).callsFake(async () => {
    await pg.exec('BEGIN');
    return { transactionId: 'test-transaction' };
  });
  sdk.on(CommitTransactionCommand).callsFake(async () => {
    await pg.exec('COMMIT');
    return {};
  });
  sdk.on(RollbackTransactionCommand).callsFake(async () => {
    await pg.exec('ROLLBACK');
    return {};
  });
  await migrate(db, files);
}, 30_000);

afterAll(() => pg.close());

it('uses versioned SQL and commits only one enrollment token or challenge use', async () => {
  await migrate(db, files);
  const ledger = await pg.query(
    'SELECT legacy_post_id, author_id, created_date, source_hash, status, new_write_ids, recorded_at, updated_at FROM migration_ledger',
  );
  expect(ledger.rows).toEqual([]);
  await expect(migrate(db, [{ id: '001_owner.sql', sql: 'SELECT 1' }])).rejects.toThrow(
    'Applied SQL migration changed',
  );

  const kv = new PostgresOwnerStore(db, clock);
  const enrollment = () =>
    kv.transact([
      { put: 'admin/owner', value: { generation: 'test-generation', keys: [] }, ifAbsent: true },
      { put: 'admin-enrollment-used/test', value: true, ifAbsent: true },
    ]);
  expect(
    (await Promise.all([enrollment(), enrollment()])).filter((result) => result.ok),
  ).toHaveLength(1);
  await kv.set('admin-challenges/test', { example: true }, { expiresAt: clock() + 1 });
  const challenges = await Promise.all([
    kv.take('admin-challenges/test'),
    kv.take('admin-challenges/test'),
  ]);
  expect(challenges.filter(Boolean)).toEqual([{ example: true }]);
  await kv.set('admin-challenges/expired', { example: true }, { expiresAt: clock() });
  expect(await kv.get('admin-challenges/expired')).toBeNull();
  expect(await kv.take('admin-challenges/expired')).toBeNull();
});

function streamRecord(
  pk: string,
  sk: string,
  before: unknown,
  after: unknown,
  sequence: string,
): DynamoDBRecord {
  const row = (value: unknown) =>
    value === null ? undefined : { v: { S: JSON.stringify(value) } };
  return {
    eventName: after === null ? 'REMOVE' : before === null ? 'INSERT' : 'MODIFY',
    eventSourceARN: 'arn:aws:dynamodb:us-east-1:111111111111:table/example/stream/2026-11-30',
    dynamodb: {
      ApproximateCreationDateTime: clock() / 1000,
      SequenceNumber: sequence,
      Keys: { pk: { S: pk }, sk: { S: sk } },
      OldImage: row(before),
      NewImage: row(after),
    },
  };
}

it('keeps public reads and writes independent while queued stream events wait for the Data API', async () => {
  const storage = createMemoryStorage(clock);
  const app = createApp({
    ...storage,
    config: {
      stage: 'local',
      siteUrl: origin,
      siteName: 'Long Tweet',
      signups: 'open',
      x: null,
      limits: DEFAULT_LIMITS,
    },
    cdn: noopInvalidator,
    now: clock,
    rateLimiter: new MemoryRateLimiter(clock),
  });
  const ownerKv = new PostgresOwnerStore(db, clock);
  const owner = { generation: 'db-test-owner', keys: [] };
  await ownerKv.set(ADMIN_KEY, owner);
  const { token } = await createAdminSession(ownerKv, owner, clock());
  const ownerApp = createAdminApp({
    kv: ownerKv,
    config: {
      origin,
      enrollmentToken: () => Promise.resolve('synthetic-owner-token-unused'),
      readContent: (now) => readPostgresContent(db, now),
    },
    now: clock,
    rateLimiter: new MemoryRateLimiter(clock),
    ip: () => 'unknown',
  });
  const ownerContent = () =>
    ownerApp.request(origin + '/api/admin/content', {
      headers: { Authorization: `Bearer ${token}` },
    });
  available = false;

  const queue: { messageId: string; body: string }[] = [];
  const sqs = new SQSClient({ region: 'us-east-1' });
  const sqsMock = mockClient(sqs);
  sqsMock.on(SendMessageBatchCommand).callsFake((input: SendMessageBatchCommand['input']) => {
    queue.push(
      ...(input.Entries ?? []).map(({ Id, MessageBody }) => ({
        messageId: Id ?? '',
        body: MessageBody ?? '',
      })),
    );
    return { Failed: [] };
  });
  const enqueue = enqueueContent(sqs, 'test-queue');
  const call = (method: string, route: string, body?: unknown, token?: string) =>
    app.request(origin + route, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });

  try {
    expect((await ownerContent()).status).toBe(503);
    expect((await call('GET', '/api/config')).status).toBe(200);
    expect((await call('GET', '/api/health')).status).toBe(200);
    const created = await call('POST', '/api/auth/local/sign-up', {
      handle: 'example',
      password: 'synthetic password',
    });
    expect(created.status).toBe(201);
    const session = (await created.json()) as SessionResponse;
    const account = await storage.kv.get(`users/${session.user.id}`);
    const writer = (lang: string) =>
      call(
        'POST',
        '/api/posts',
        { title: 'Synthetic example', markdown: 'Fixture post text', lang },
        session.token,
      );
    const results = await Promise.all([writer('en'), writer('fr'), writer('en')]);
    const ids = await Promise.all(
      results.map(async (result) => {
        expect(result.status).toBe(201);
        return ((await result.json()) as { id: string }).id;
      }),
    );
    const postRecords = await Promise.all(ids.map((id) => storage.kv.get(`posts/${id}`)));
    expect(
      new TextDecoder().decode((await storage.blobs.get(pageKey(ids[0] ?? ''))) ?? undefined),
    ).toContain('Fixture post text');

    const id = ids[0] ?? '';
    expect((await call('DELETE', `/api/posts/${id}`, undefined, session.token)).status).toBe(204);
    const deleted = streamEvents(
      streamRecord('posts', id, postRecords[0], await storage.kv.get(`posts/${id}`), '101'),
    );
    expect(await storage.blobs.get(pageKey(id))).toBeNull();
    const published = ids.flatMap((post, index) =>
      streamEvents(streamRecord('posts', post, null, postRecords[index], '100')),
    );
    await enqueue([
      ...deleted,
      ...published,
      ...published,
      ...streamEvents(streamRecord('users', session.user.id, null, account, '100')),
    ]);
    expect(
      queue.every((message) => !/title|excerpt|markdown|password|handle/i.test(message.body)),
    ).toBe(true);
    const pending = [...queue];
    const process = ingestHandler(db, clock);
    const batch = () => ({ Records: queue }) as SQSEvent;
    await expect(process(batch())).rejects.toMatchObject({ name: 'DatabaseResumingException' });
    expect(queue).toEqual(pending);
    available = true;

    expect(await process(batch())).toEqual({ batchItemFailures: [] });
    queue.length = 0;
    const replay = published.find((event) => event.entity_id === ids[1]);
    if (!replay?.stream_sequence)
      throw new Error('Expected stream identity on the published event');
    // The stream identity still detects the replay when the canonical key differs.
    await enqueue([{ ...replay, created_at: '2026-11-29T12:30:00Z' }]);
    expect(await process(batch())).toEqual({ batchItemFailures: [] });
    queue.length = 0;
    await backfillContentEvents(storage.kv, enqueue);
    await process(batch());
    await process({ maintenance: true });
    expect((await ownerContent()).status).toBe(200);
    const stats = await readPostgresContent(db, clock());
    expect(stats).toMatchObject({
      posts: 2,
      deletions: 1,
      accounts: { local: 1, x: 0 },
      languages: [
        { tag: 'en', posts: 1 },
        { tag: 'fr', posts: 1 },
      ],
    });
    for (const periods of Object.values(stats.activity)) {
      expect(periods.at(-1)).toMatchObject({ posts: 2, authors: 1 });
    }
    expect((await pg.query('SELECT id FROM posts WHERE deleted_at IS NOT NULL')).rows).toEqual([
      { id },
    ]);
    expect((await pg.query('SELECT id FROM authors WHERE deleted_at IS NULL')).rows).toEqual([
      { id: session.user.id },
    ]);
    expect(
      (
        await pg.query(
          'SELECT stream_sequence FROM content_events WHERE stream_key = $1 ORDER BY stream_sequence',
          [replay.stream_key],
        )
      ).rows,
    ).toEqual([{ stream_sequence: '100' }]);
  } finally {
    available = true;
    sqsMock.restore();
  }
}, 30_000);

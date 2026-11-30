import { once } from 'node:events';
import { createServer } from 'node:http';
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
import { getRequestListener } from '@hono/node-server';
import type { DynamoDBRecord, SQSEvent } from 'aws-lambda';
import { mockClient } from 'aws-sdk-client-mock';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { fakeDynamo } from '../../../tests/aws-fakes';
import { DynamoKeyValueStore } from '../adapters/dynamodb';
import { createMemoryStorage } from '../adapters/memory';
import { backfillContentEvents } from '../admin/backfill';
import { createAdminApp } from '../admin/routes';
import { ADMIN_KEY, createAdminSession } from '../admin/sessions';
import { createApp } from '../app';
import { noopInvalidator } from '../cdn';
import { DEFAULT_LIMITS } from '../config';
import { MemoryRateLimiter } from '../rate-limit';
import { ADMIN_SESSION_COOKIE } from '../../shared/constants';
import type { SessionResponse } from '../../shared/types';
import { createSiteListener } from '../site-listener';
import { readPostgresContent } from './content';
import { DataApi, OWNER_DATABASE, dbRequestDeadline } from './data';
import { streamEvents, type RelayStreamRecord } from './events';
import { ingestHandler } from './ingest';
import { migrate, readMigrations } from './migrate';
import { PostgresOwnerStore } from './owner-store';
import { enqueueContent, relayHandler } from './queue';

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
  await migrate(db, files, { admin: 'test-admin-password', ingest: 'test-ingest-password' });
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

it('isolates SQL privileges by owner runtime role', async () => {
  await pg.exec('SET ROLE longtweet_ingest');
  try {
    await expect(pg.query('SELECT * FROM owner_state')).rejects.toMatchObject({ code: '42501' });
    await expect(pg.query("SELECT owner_take('admin/owner', 0)")).rejects.toMatchObject({
      code: '42501',
    });
    await expect(pg.query("SELECT configure_owner_roles('test', 'test')")).rejects.toMatchObject({
      code: '42501',
    });
    await expect(pg.query('SELECT maintain_content_rollups()')).resolves.toBeDefined();
  } finally {
    await pg.exec('RESET ROLE');
  }
  await pg.exec('SET ROLE longtweet_admin');
  try {
    await expect(pg.query('SELECT * FROM owner_state')).resolves.toBeDefined();
    await expect(readPostgresContent(db, clock())).resolves.toBeDefined();
    await expect(pg.query('DELETE FROM content_events')).rejects.toMatchObject({ code: '42501' });
  } finally {
    await pg.exec('RESET ROLE');
  }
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

it('serves and deletes public posts during outages and replays a deletion after stream retention', async () => {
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
  const server = createServer(
    createSiteListener({
      blobs: storage.blobs,
      siteName: 'Long Tweet',
      api: getRequestListener(app.fetch),
      adminApi: getRequestListener(ownerApp.fetch),
      readClientFile: () => Promise.resolve(null),
    }),
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test server address');
  const site = `http://127.0.0.1:${address.port}`;
  const ownerContent = () =>
    fetch(site + '/api/admin/content', {
      headers: { Cookie: `${ADMIN_SESSION_COOKIE}=${token}` },
    });
  available = false;

  const queue: { messageId: string; body: string }[] = [];
  const sqs = new SQSClient({ region: 'us-east-1' });
  const sqsMock = mockClient(sqs);
  let queueAvailable = true;
  sqsMock.on(SendMessageBatchCommand).callsFake((input: SendMessageBatchCommand['input']) => {
    if (!queueAvailable) throw new Error('Queue unavailable');
    queue.push(
      ...(input.Entries ?? []).map(({ Id, MessageBody }) => ({
        messageId: Id ?? '',
        body: MessageBody ?? '',
      })),
    );
    return { Failed: [] };
  });
  const enqueue = enqueueContent(sqs, 'test-queue');
  const journal = fakeDynamo();
  let journalTime = clock();
  const fallback = new DynamoKeyValueStore({
    client: journal.client,
    tableName: 'test-relay-fallback',
    now: () => journalTime,
  });
  const pendingReports: boolean[] = [];
  const relayOptions = {
    now: () => journalTime,
    reportPending: (pending: boolean) => {
      pendingReports.push(pending);
    },
  };
  const relay = relayHandler(enqueue, fallback, relayOptions);
  const call = (method: string, route: string, body?: unknown, token?: string) =>
    fetch(site + route, {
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
    const id = ids[0] ?? '';
    const publicPost = await fetch(site + '/' + id);
    expect(publicPost.status).toBe(200);
    expect(await publicPost.text()).toContain('Fixture post text');
    expect(publicPost.headers.get('content-type')).toContain('text/html');
    expect((await call('DELETE', `/api/posts/${id}`, undefined, session.token)).status).toBe(204);
    const deleted = streamRecord(
      'posts',
      id,
      postRecords[0],
      await storage.kv.get(`posts/${id}`),
      '101',
    );
    expect((await fetch(site + '/' + id)).status).toBe(404);
    const remaining = ids[1];
    if (!remaining) throw new Error('Missing a remaining post');
    expect((await fetch(site + '/' + remaining)).status).toBe(200);
    const publications = ids.map((post, index) =>
      streamRecord('posts', post, null, postRecords[index], '100'),
    );
    const published = publications.flatMap(streamEvents);
    queueAvailable = false;
    await relay({ Records: [deleted] });
    expect(queue).toEqual([]);
    expect((await fallback.listPage('owner-relay/', { limit: 5 })).keys).toHaveLength(1);
    const expiresAt = clock() + 14 * 24 * 60 * 60_000;
    expect([...journal.items.values()].map((item) => item.ttl?.N)).toEqual([
      String(expiresAt / 1000),
    ]);
    journalTime += 60 * 60_000;
    await relay({ Records: [deleted] });
    expect([...journal.items.values()].map((item) => item.ttl?.N)).toEqual([
      String(expiresAt / 1000),
    ]);
    await expect(relay({ replay: true })).rejects.toThrow('Queue unavailable');
    expect(pendingReports).toEqual([true]);

    // A fresh invocation can replay the metadata without the source shard.
    journalTime = clock() + 25 * 60 * 60_000;
    queueAvailable = true;
    await relayHandler(enqueue, fallback, relayOptions)({ replay: true });
    const deletion = streamEvents(deleted).find(({ kind }) => kind === 'post_deleted');
    expect(deletion).toBeDefined();
    expect(queue.map(({ body }) => JSON.parse(body) as unknown)).toContainEqual(deletion);
    expect((await fallback.listPage('owner-relay/', { limit: 5 })).keys).toEqual([]);
    await relay({ replay: true });
    expect(pendingReports).toEqual([true, true, false]);
    await relay({
      Records: [
        ...publications,
        ...publications,
        streamRecord('users', session.user.id, null, account, '100'),
      ],
    });
    expect((await fallback.listPage('owner-relay/', { limit: 5 })).keys).toEqual([]);
    expect(
      queue.every((message) => !/title|excerpt|markdown|password|handle/i.test(message.body)),
    ).toBe(true);
    const pending = [...queue];
    const process = ingestHandler(db);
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
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}, 30_000);

it('replays a deletion from the AWS CLI v2 GetRecords payload', async () => {
  const streamArn =
    'arn:aws:dynamodb:us-east-1:111111111111:table/example/stream/2026-11-30T12:00:00.000';
  const id = 'cli-replay';
  const cliPage = {
    NextShardIterator: 'fixture-next-iterator',
    Records: [
      {
        eventID: 'fixture-event-id',
        eventName: 'MODIFY',
        eventVersion: '1.1',
        eventSource: 'aws:dynamodb',
        awsRegion: 'us-east-1',
        dynamodb: {
          ApproximateCreationDateTime: '2026-11-30T12:30:00+00:00',
          Keys: { pk: { S: 'posts' }, sk: { S: id } },
          OldImage: {
            v: {
              S: JSON.stringify({
                id,
                authorId: 'test-writer',
                createdAt: '2026-11-27T09:00:00Z',
                lang: 'en',
                provider: 'local',
              }),
            },
          },
          NewImage: { v: { S: '{"deleted":true}' } },
          SequenceNumber: '123456789012345678901',
          SizeBytes: 180,
          StreamViewType: 'NEW_AND_OLD_IMAGES',
        },
      },
    ],
  } as const;
  // The runbook's jq step adds the source ARN and drops the shard iterator.
  const payload = {
    Records: cliPage.Records.map((record) => ({ ...record, eventSourceARN: streamArn })),
  };
  const sqs = new SQSClient({ region: 'us-east-1' });
  const queue = mockClient(sqs);
  queue.on(SendMessageBatchCommand).resolves({});
  try {
    await relayHandler(enqueueContent(sqs, 'test-queue'), createMemoryStorage(clock).kv)(payload);
    const messages = queue.commandCalls(SendMessageBatchCommand).flatMap(({ args }) =>
      (args[0].input.Entries ?? []).map(({ Id, MessageBody }) => ({
        messageId: Id ?? '',
        body: MessageBody ?? '',
      })),
    );
    expect(messages.map(({ body }) => JSON.parse(body) as unknown)).toContainEqual({
      kind: 'post_deleted',
      entity_id: id,
      author_id: 'test-writer',
      language: 'en',
      provider: 'local',
      created_at: '2026-11-27T09:00:00.000Z',
      occurred_at: '2026-11-30T12:30:00.000Z',
      stream_key: `${streamArn}/posts/${id}`,
      stream_sequence: '123456789012345678901',
    });
    expect(await ingestHandler(db)({ Records: messages } as SQSEvent)).toEqual({
      batchItemFailures: [],
    });
    expect(
      (
        await pg.query('SELECT id FROM posts WHERE id = $1 AND deleted_at = $2', [
          id,
          '2026-11-30T12:30:00.000Z',
        ])
      ).rows,
    ).toEqual([{ id }]);
  } finally {
    queue.restore();
  }
});

it.each([undefined, null, {}, true, Infinity, 1e20, '1796041800', '2026-02-31T12:30:00Z'])(
  'rejects invalid stream timestamps (%s) without a RangeError',
  (timestamp) => {
    const record = streamRecord('posts', 'cli-replay', null, {}, '12');
    const malformed = {
      ...record,
      dynamodb: { ...record.dynamodb, ApproximateCreationDateTime: timestamp },
    } as RelayStreamRecord;
    expect(() => streamEvents(malformed)).toThrow('Invalid content stream timestamp');
  },
);

it('acknowledges healthy queue messages when validation and SQL reject individual records', async () => {
  await pg.exec("ALTER TABLE content_events ADD CHECK (entity_id <> 'fixture-row-error')");
  const row = {
    kind: 'account_created',
    provider: 'local',
    created_at: '2026-11-30T12:00:00Z',
    occurred_at: '2026-11-30T12:00:00Z',
  };
  const badSource = streamRecord('users', 'fixture-invalid-source', null, {}, '32');
  badSource.eventSourceARN = 'bad\0source';
  expect(() => streamEvents(badSource)).toThrow('Incomplete content stream record');
  const messages = ['fixture-good-account', 'fixture-row-error', 'fixture\0invalid'].map(
    (entity_id, index) => ({
      messageId: String(index),
      body: JSON.stringify({ ...row, entity_id }),
    }),
  );
  const badStreamKeys = ['bad\0key', 'bad\nkey', 'bad\uD800key', 'a'.repeat(513)];
  for (const [index, stream_key] of badStreamKeys.entries()) {
    messages.push({
      messageId: `bad-key-${index}`,
      body: JSON.stringify({
        ...row,
        entity_id: `fixture-invalid-key-${index}`,
        stream_key,
        stream_sequence: '32',
      }),
    });
  }
  try {
    await pg.exec('SET ROLE longtweet_ingest');
    const result = await ingestHandler(db)({ Records: messages } as SQSEvent);
    expect(result?.batchItemFailures.map(({ itemIdentifier }) => itemIdentifier).sort()).toEqual([
      '1',
      '2',
      'bad-key-0',
      'bad-key-1',
      'bad-key-2',
      'bad-key-3',
    ]);
  } finally {
    await pg.exec('RESET ROLE');
  }
  expect((await pg.query("SELECT id FROM authors WHERE id LIKE 'fixture-%'")).rows).toEqual([
    { id: 'fixture-good-account' },
  ]);
});

it('returns a waking response when a Data API request reaches its deadline', async () => {
  const store = createMemoryStorage(clock).kv;
  const app = createAdminApp({
    kv: store,
    config: {
      origin,
      enrollmentToken: () => Promise.resolve('fixture-enrollment'),
      readContent: () =>
        dbRequestDeadline.run(AbortSignal.abort(), () => readPostgresContent(db, clock())),
    },
    rateLimiter: new MemoryRateLimiter(clock),
    ip: () => 'unknown',
    now: clock,
  });
  const owner = { generation: 'deadline-test', keys: [] };
  await store.set(ADMIN_KEY, owner);
  const { token } = await createAdminSession(store, owner, clock());
  const result = await app.request(origin + '/api/admin/content', {
    headers: { Cookie: `${ADMIN_SESSION_COOKIE}=${token}` },
  });
  expect(result.status).toBe(503);
  expect(result.headers.get('Retry-After')).toBe('2');
  expect(await result.json()).toEqual({ error: 'database_waking' });
});

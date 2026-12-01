import { writeFile } from 'node:fs/promises';
import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectVersionsCommand,
  PutObjectCommand,
  type GetObjectCommandInput,
  type S3Client,
} from '@aws-sdk/client-s3';
import { DynamoDBClient, DescribeBackupCommand } from '@aws-sdk/client-dynamodb';
import { RDSClient, DescribeDBClusterSnapshotsCommand } from '@aws-sdk/client-rds';
import type { RDSDataClient } from '@aws-sdk/client-rds-data';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeAll, beforeEach, expect, it, vi } from 'vitest';
import path from 'node:path';
import {
  MIGRATION_LOCK_KEY,
  MIGRATION_LOCK_TOKEN_KEY,
  MIGRATION_MAINTENANCE_KEY,
} from '../../../src/server/maintenance';
import { readMigrationRuns } from '../../../src/server/owner-db/migration-runs';
import { fakeDynamo, fakeS3 } from '../../../tests/aws-fakes';
import { migrateCli } from '../cli/migrate';
import { maintenanceCli } from '../cli/maintenance';
import { rollbackCli } from '../cli/rollback';
import { verifyBackups, type ApplyWindow } from '../load/backups';
import { PUT_SETTLE_MS } from '../load/ledger';
import { MigrationLock } from '../load/lock';
import { S3_REQUEST_TIMEOUT_MS } from '../load/s3-deadline';
import { ATTEMPT_ID_METADATA, awsStore, kvWriteId, withoutMarker } from '../load/store';
import { userPostKey } from '../target/model';
import { LocalSnapshot, publishSnapshot } from '../snapshot/store';
import { must } from '../util/common';
import { legacyPostHtml } from './fixtures/legacy-template';
import { writeLegacyBucket } from './fixtures/generate';
import { tempDir } from './helpers';
import { ledgerDb } from './ledger-db';

const region = 'us-east-1';
const account = '123456789012';
const cluster = `arn:aws:rds:${region}:${account}:cluster:fixture-owner`;
const backupDate = new Date('2026-11-01T23:50:00.000Z');
const applyAt = Date.parse('2026-11-02T00:00:00.000Z');
const snapshotDate = '2020-07-20T00:00:00.000Z';
const first = 'AaLedger1';
const second = 'BbLedger2';
let postgres: Awaited<ReturnType<typeof ledgerDb>>;
let databaseTime = applyAt;

beforeAll(async () => {
  postgres = await ledgerDb(() => databaseTime);
}, 30_000);
beforeEach(async () => {
  await postgres.pg.exec('TRUNCATE migration_runs, migration_target_fences CASCADE');
});

async function target(label: string, maintenance = true) {
  const table = `fixture-${label}-table`;
  const bucket = `fixture-${label}-bucket`;
  const dir = await tempDir('migration-ledger');
  const tableArn = `arn:aws:dynamodb:${region}:${account}:table/${table}`;
  const proof = { dynamodb: `${tableArn}/backup/123-abc`, aurora: 'fixture-backup' };
  const dynamo = fakeDynamo();
  const s3 = fakeS3(bucket);
  const backupClient = new DynamoDBClient({ region });
  const rds = new RDSClient({ region });
  const ddbStub = mockClient(backupClient);
  const rdsStub = mockClient(rds);
  const stubDynamo = (created: Date = backupDate) =>
    ddbStub.on(DescribeBackupCommand, { BackupArn: proof.dynamodb }).resolves({
      BackupDescription: {
        BackupDetails: {
          BackupArn: proof.dynamodb,
          BackupName: 'fixture-ddb-backup',
          BackupCreationDateTime: created,
          BackupStatus: 'AVAILABLE',
          BackupType: 'USER',
        },
        SourceTableDetails: {
          TableArn: tableArn,
          KeySchema: [],
          TableName: table,
          TableId: 'fixture',
          TableCreationDateTime: new Date(),
          ProvisionedThroughput: undefined,
        },
      },
    });
  const stubAurora = (created: Date = backupDate) =>
    rdsStub
      .on(DescribeDBClusterSnapshotsCommand, { DBClusterSnapshotIdentifier: proof.aurora })
      .resolves({
        DBClusterSnapshots: [
          {
            DBClusterSnapshotIdentifier: proof.aurora,
            DBClusterSnapshotArn: `arn:aws:rds:${region}:${account}:cluster-snapshot:${proof.aurora}`,
            DBClusterIdentifier: 'fixture-owner',
            SnapshotType: 'manual',
            SnapshotCreateTime: created,
            Status: 'available',
          },
        ],
      });
  stubDynamo();
  stubAurora();
  const cfn = new CloudFormationClient({ region });
  mockClient(cfn)
    .on(DescribeStacksCommand, { StackName: 'LongTweet-staging' })
    .resolves({
      Stacks: [
        {
          StackName: 'LongTweet-staging',
          StackId: `arn:aws:cloudformation:${region}:${account}:stack/LongTweet-staging/fixture`,
          CreationTime: new Date(0),
          StackStatus: 'UPDATE_COMPLETE',
          Outputs: [
            { OutputKey: 'TableName', OutputValue: table },
            { OutputKey: 'TableArn', OutputValue: tableArn },
            { OutputKey: 'BucketName', OutputValue: bucket },
            { OutputKey: 'OwnerMigrationClusterArn', OutputValue: cluster },
            {
              OutputKey: 'OwnerMigrationSecretArn',
              OutputValue: `arn:aws:secretsmanager:${region}:${account}:secret:fixture`,
            },
          ],
        },
      ],
    });
  const config = path.join(dir, 'target.json');
  await writeFile(config, JSON.stringify({ stage: 'staging' }));
  const targetArgs = ['--target', `config:${config}`];
  const aws = { dynamo: () => dynamo.client, s3: () => s3.client };
  const lines: string[] = [];
  const deps = {
    aws,
    cloudFormation: () => cfn,
    ledger: postgres.ledger,
    lockSettleMs: 0,
    log: (line: string) => lines.push(line),
    verifyBackups: (
      spec: Parameters<typeof verifyBackups>[0],
      supplied: typeof proof,
      window: ApplyWindow,
    ) => verifyBackups(spec, supplied, window, { dynamo: backupClient, rds }),
  };
  const snapshot = async (suffix: string, revision = 'First', ids = [first, second]) => {
    const dirName = path.join(dir, suffix);
    await writeLegacyBucket(
      dirName,
      ids.map((id) => ({
        key: id,
        bytes: Buffer.from(
          legacyPostHtml({
            id,
            user: '100100',
            handle: 'fixture_writer',
            title: `${revision} draft`,
            text: 'A made-up post about growing basil.',
            createdDate: snapshotDate,
          }),
        ),
        lastModified: snapshotDate,
        contentType: 'text/html',
      })),
    );
    return dirName;
  };
  const runId = () => {
    const line = must(lines.findLast((entry) => entry.startsWith('Migration ledger run ')));
    return line.slice('Migration ledger run '.length);
  };
  const run = async (snapshot: string, ...opts: string[]) =>
    migrateCli([...targetArgs, '--snapshot', snapshot, '--concurrency', '1', ...opts], deps);
  const backup = ['--dynamodb-backup', proof.dynamodb, '--aurora-snapshot', proof.aurora];
  const store = awsStore(table, bucket, region, aws);
  if (maintenance) await store.kvCreate(MIGRATION_MAINTENANCE_KEY, { enabled: true });
  return {
    bucket,
    dynamo,
    s3,
    ddbStub,
    rdsStub,
    stubDynamo,
    stubAurora,
    proof,
    backup,
    deps,
    snapshot,
    run,
    runId,
    lines,
    targetArgs,
    store,
    maintenance: (action: 'on' | 'off' | 'settle') => maintenanceCli([action, ...targetArgs], deps),
    undo: (...opts: string[]) => rollbackCli([...targetArgs, ...opts], deps),
  };
}

it('records a dry-run plan in a single ledger row with no target writes', async () => {
  const t = await target('dry', false);
  const snapshot = await t.snapshot('source');
  expect(await t.run(snapshot, '--dry-run', '--operator', 'staging-operator')).toBe(0);
  const id = t.runId();
  const source = await new LocalSnapshot(snapshot).readVerifiedManifest();
  expect(await postgres.ledger().run(id)).toMatchObject({
    snapshotHash: source.hash,
    operator: 'staging-operator',
    mode: 'dry-run',
    status: 'completed',
  });
  expect((await readMigrationRuns(postgres.db)).find((run) => run.id === id)).toMatchObject({
    expected: 2,
    imported: 2,
    skipped: 0,
    failed: 0,
    uncertain: 0,
    mismatch: false,
  });
  expect((await postgres.ledger().counts(id)).imported).toBe(0);
  expect(await postgres.ledger().entries(id)).toEqual([]);
  expect(
    t.dynamo.calls().filter(({ command }) => /Put|Delete|Transact|Update/.test(command)),
  ).toEqual([]);
  expect(t.s3.calls().filter(({ command }) => /Put|Delete/.test(command))).toEqual([]);
  expect(t.ddbStub.calls()).toHaveLength(0);
  expect(t.rdsStub.calls()).toHaveLength(0);
});

it('refuses missing or unusable backups and refuses to begin when the ledger is down', async () => {
  const t = await target('backup', false);
  const snapshot = await t.snapshot('source');
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    expect(await t.run(snapshot)).toBe(64);
    expect(errors).toHaveBeenLastCalledWith(expect.stringContaining('Apply requires'));
    t.rdsStub.on(DescribeDBClusterSnapshotsCommand).resolves({ DBClusterSnapshots: [] });
    expect(await t.run(snapshot, ...t.backup)).toBe(2);
    expect(errors).toHaveBeenLastCalledWith(expect.stringContaining('manual Aurora snapshot'));
    postgres.failQueries(() => true);
    expect(await t.run(snapshot, ...t.backup)).toBe(2);
    expect(errors).toHaveBeenLastCalledWith(
      expect.stringContaining('Migration ledger unavailable'),
    );
    expect(t.lines).not.toContain(expect.stringContaining('Migration ledger run'));
    expect(t.dynamo.calls()).toEqual([]);
    expect(t.s3.calls()).toEqual([]);
  } finally {
    postgres.failQueries(() => false);
    errors.mockRestore();
  }
});

it('refuses stale and future timestamps for both required backups', async () => {
  const t = await target('backup-window', false);
  const snapshot = await t.snapshot('source');
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const { manifest } = await new LocalSnapshot(snapshot).readVerifiedManifest();
    for (const date of [new Date(Date.parse(manifest.completedAt) - 1000), new Date(applyAt + 1)]) {
      t.stubDynamo(date);
      expect(await t.run(snapshot, ...t.backup)).toBe(2);
      expect(errors).toHaveBeenLastCalledWith(
        expect.stringContaining('The DynamoDB backup must be after the export'),
      );
      t.stubDynamo();
      t.stubAurora(date);
      expect(await t.run(snapshot, ...t.backup)).toBe(2);
      expect(errors).toHaveBeenLastCalledWith(
        expect.stringContaining('The Aurora snapshot must be after the export'),
      );
      t.stubAurora();
    }
    expect(t.dynamo.calls()).toEqual([]);
    expect(t.s3.calls()).toEqual([]);
  } finally {
    errors.mockRestore();
  }
});

it.each([
  { clock: 'slow', offset: -10, backupOffset: -24 * 60 - 5 },
  { clock: 'fast', offset: 10, backupOffset: 5 },
])(
  'checks both backup timestamps with a $clock workstation clock',
  async ({ clock, offset, backupOffset }) => {
    const t = await target(`backup-clock-${clock}`, false);
    const snapshot = await t.snapshot('source', 'First', [first]);
    const reader = new LocalSnapshot(snapshot);
    const exportManifest = await reader.readManifest();
    await publishSnapshot(reader, {
      ...exportManifest,
      takenAt: '2026-10-30T00:00:00Z',
      completedAt: '2026-10-30T00:05:00Z',
    });
    const invalid = new Date(applyAt + backupOffset * 60_000);
    const workstation = vi.spyOn(Date, 'now').mockReturnValue(applyAt + offset * 60_000);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      t.stubDynamo(invalid);
      expect(await t.run(snapshot, ...t.backup)).toBe(2);
      expect(errors).toHaveBeenLastCalledWith(
        expect.stringContaining('The DynamoDB backup must be after the export'),
      );
      t.stubDynamo();
      t.stubAurora(invalid);
      expect(await t.run(snapshot, ...t.backup)).toBe(2);
      expect(errors).toHaveBeenLastCalledWith(
        expect.stringContaining('The Aurora snapshot must be after the export'),
      );
      expect(t.dynamo.calls()).toEqual([]);
      expect(t.s3.calls()).toEqual([]);

      t.stubAurora();
      expect(await t.maintenance('on')).toBe(0);
      expect(await t.run(snapshot, ...t.backup)).toBe(0);
      const run = must(await postgres.ledger().run(t.runId()));
      expect(Date.parse(run.startedAt)).toBe(applyAt);
    } finally {
      errors.mockRestore();
      workstation.mockRestore();
    }
  },
);

it('records backups and write IDs, skips matching hashes and rolls back exact earlier versions', async () => {
  const t = await target('roundtrip');
  const original = await t.snapshot('before');
  const revised = await t.snapshot('after', 'Second');
  expect(await t.run(original, ...t.backup)).toBe(0);
  const before = {
    record: await t.store.kvGet(`posts/${first}`),
    page: await t.store.blobGet(`posts/${first}`),
    versions: await t.store.blobVersions(`posts/${first}`),
  };
  expect(await t.run(revised, ...t.backup)).toBe(0);
  const secondRun = t.runId();
  expect(await postgres.ledger().run(secondRun)).toMatchObject({
    backups: t.proof,
    snapshotLocation: revised,
  });
  const { rows } = await postgres.pg.query<{ s3_version_id: string; write_id: string }>(
    'SELECT s3_version_id, write_id FROM migration_ledger WHERE run_id = $1 AND legacy_post_id = $2',
    [secondRun, first],
  );
  const changed = await t.store.blobGet(`posts/${first}`);
  expect(changed?.versionId).not.toBe(before.page?.versionId);
  expect(rows).toHaveLength(1);
  expect(rows[0]?.s3_version_id).toBe(must(changed).versionId);
  expect(rows[0]?.write_id.startsWith(`${secondRun}:`)).toBe(true);

  expect(await t.run(revised, ...t.backup)).toBe(0);
  expect(await postgres.ledger().counts(t.runId())).toMatchObject({
    expected: 2,
    imported: 0,
    skipped: 2,
  });
  expect(await postgres.ledger().entries(t.runId())).toEqual([]);
  expect(await t.undo('--run', secondRun)).toBe(0);
  expect(await t.store.kvGet(`posts/${first}`)).toEqual(before.record);
  expect(await t.store.blobGet(`posts/${first}`)).toEqual(before.page);
  expect(await t.store.blobVersions(`posts/${first}`)).toEqual(before.versions);
  expect(await t.run(revised, ...t.backup)).toBe(0);
  expect(await postgres.ledger().counts(t.runId())).toMatchObject({ imported: 2, skipped: 0 });
});

it('records count mismatches even when the imported posts themselves are sound', async () => {
  const t = await target('mismatch');
  const snapshot = await t.snapshot('source', 'First', [first]);
  await t.store.kvCreate('posts/unrelated', { state: 'live' });
  await t.store.blobCreate('posts/healthchk', Buffer.from('Health check'), {});
  expect(await t.run(snapshot, ...t.backup)).toBe(1);
  expect((await readMigrationRuns(postgres.db)).find((run) => run.id === t.runId())).toMatchObject({
    status: 'failed',
    expected: 1,
    imported: 1,
    mismatch: true,
    dynamodb: 2,
    s3: 1,
  });
  expect(t.lines.join('\n')).toContain('FAIL source, ledger and destination post counts match');
});

it.each([
  'DynamoDB claim',
  'S3 page',
  'superseded S3 page',
  'corrupt S3 page',
  'corrupt superseded S3 page',
] as const)('checks proof of a %s after its outcome was lost', async (kind) => {
  const t = await target(`resume-${kind.toLowerCase().replaceAll(' ', '-')}`);
  const superseded = kind.includes('superseded');
  const corrupt = kind.includes('corrupt');
  const uncertain = superseded || corrupt;
  const snapshot = await t.snapshot('source', 'First', [first]);
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    let pageSeq: number | null = null;
    postgres.failQueries((_sql, values) => {
      const intent = values.get('intent');
      if (typeof intent === 'string' && intent.includes(`"store":"blob","key":"posts/${first}"`))
        pageSeq = Number(values.get('seq'));
      return values.has('outcome') && (kind === 'DynamoDB claim' || pageSeq === values.get('seq'));
    });
    expect(await t.run(snapshot, ...t.backup)).toBe(2);
    const id = t.runId();
    const key = `posts/${first}`;
    const claim = await t.store.kvGet(key);
    const page = await t.store.blobGet(key);
    expect(claim).toMatchObject({ state: 'publishing' });
    expect(page !== null).toBe(kind !== 'DynamoDB claim');
    if (superseded && page)
      expect(await t.store.blobReplace(key, page.etag, page.body, {})).not.toBeNull();
    if (corrupt && page) {
      const old = t.s3.versions.get(key)?.find((version) => version.versionId === page.versionId);
      must(old?.object).body = Buffer.from('Different bytes with the same write ID');
    }
    const callsBefore = t.s3.calls().length;
    const versionsBefore = await t.store.blobVersions(key);
    postgres.failQueries(() => false);
    if (kind === 'S3 page' && page) {
      const ledger = postgres.ledger();
      const pending = must(
        (await ledger.entries(id)).find((entry) => entry.store === 'blob' && entry.key === key),
      );
      const journal = await ledger.journal(id, must(await ledger.run(id)).writeFence);
      await journal.outcome(pending.seq, 'ambiguous', { versionId: page.versionId });
      expect(await ledger.counts(id)).toMatchObject({ uncertain: 1 });
    }
    expect(await t.run(snapshot, '--resume', id)).toBe(uncertain ? 1 : 0);
    const entries = await postgres.ledger().entries(id);
    expect(entries.find((entry) => entry.writeId === kvWriteId(claim))?.status).toBe('done');
    const versions = await t.store.blobVersions(key);
    expect(versions).toHaveLength(superseded ? 2 : 1);
    if (page) {
      const entry = entries.find((entry) => entry.store === 'blob' && entry.key === key);
      if (uncertain) expect(entry?.status).toBe('ambiguous');
      else expect(entry).toMatchObject({ status: 'done', versionId: page.versionId });
      expect(
        t.s3
          .calls()
          .slice(callsBefore)
          .some(({ command, input }) => {
            const get = input as GetObjectCommandInput;
            return (
              command === 'GetObjectCommand' && get.Key === key && get.VersionId === page.versionId
            );
          }),
      ).toBe(true);
      expect(versions).toEqual(versionsBefore);
    }
    if (uncertain) expect(await t.store.kvGet(key)).toEqual(claim);
    expect(await postgres.ledger().counts(id)).toMatchObject({
      imported: uncertain ? 0 : 1,
      uncertain: uncertain ? 1 : 0,
    });
  } finally {
    postgres.failQueries(() => false);
    errors.mockRestore();
  }
});

it('resumes after the page outcome but before the final commit intent with no new S3 versions', async () => {
  const t = await target('resume-commit');
  const snapshot = await t.snapshot('source', 'First', [first]);
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    postgres.failQueries(
      (sql, values) =>
        sql.includes('INSERT INTO migration_writes') &&
        String(values.get('intent')).includes('"commit":true'),
    );
    expect(await t.run(snapshot, ...t.backup)).toBe(2);
    const id = t.runId();
    const pageKey = `posts/${first}`;
    const contentKey = `content/${first}.json`;
    const pageBefore = await t.store.blobVersions(pageKey);
    const contentBefore = await t.store.blobVersions(contentKey);
    const written = (await postgres.ledger().entries(id)).filter(
      (entry) => entry.unitKind === 'post',
    );
    expect(written.find((entry) => entry.key === pageKey)).toMatchObject({ status: 'done' });
    expect(written.some((entry) => entry.commit)).toBe(false);
    postgres.failQueries(() => false);
    expect(await t.run(snapshot, '--resume', id)).toBe(0);
    expect(await t.store.blobVersions(pageKey)).toEqual(pageBefore);
    expect(await t.store.blobVersions(contentKey)).toEqual(contentBefore);
    expect(await t.store.kvGet(pageKey)).toMatchObject({ state: 'live' });
    expect(
      (await postgres.ledger().entries(id)).filter((entry) => entry.unitKind === 'post'),
    ).toHaveLength(written.length + 1);
  } finally {
    postgres.failQueries(() => false);
    errors.mockRestore();
  }
});

it('a resumed runner sends no S3 PUT after a successor takes its lock', async () => {
  const t = await target('resumed-lost-fence');
  const snapshot = await t.snapshot('source', 'First', [first]);
  const key = `posts/${first}`;
  const isPageIntent = (sql: string, intent: string) =>
    sql.includes('INSERT INTO migration_writes') &&
    intent.includes(`"store":"blob","key":"${key}"`);
  const takeover: { successor?: MigrationLock } = {};
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    postgres.failQueries((sql, values) => isPageIntent(sql, String(values.get('intent'))));
    expect(await t.run(snapshot, ...t.backup)).toBe(2);
    const id = t.runId();
    const claim = await t.store.kvGet(key);
    expect(claim).toMatchObject({ state: 'publishing' });
    const puts = () => t.s3.calls().filter(({ command }) => command === 'PutObjectCommand');
    const before = puts();
    postgres.failQueries(async (sql, values) => {
      if (isPageIntent(sql, String(values.get('intent')))) {
        const old = await t.store.kvGet(MIGRATION_LOCK_KEY);
        expect(await t.store.kvDeleteIf(MIGRATION_LOCK_KEY, old)).toBe(true);
        takeover.successor = await MigrationLock.acquire(t.store, {
          runId: 'successor',
          owner: 'migration',
          settleMs: 0,
        });
      }
      return false;
    });
    expect(await t.run(snapshot, '--resume', id)).toBe(2);
    expect(await t.store.kvGet(MIGRATION_LOCK_KEY)).toMatchObject({ runId: 'successor' });
    expect(puts()).toEqual(before);
    expect(await t.store.blobVersions(key)).toHaveLength(0);
    expect(await t.store.kvGet(key)).toEqual(claim);
  } finally {
    postgres.failQueries(() => false);
    errors.mockRestore();
    await takeover.successor?.release();
  }
});

function probePuts(
  client: S3Client,
  beforePut: (key: string, signal: AbortSignal | undefined, put: PutObjectCommand) => Promise<void>,
) {
  return new Proxy(client, {
    get(target, prop) {
      if (prop === 'send') {
        return async (
          command: Parameters<S3Client['send']>[0],
          options?: { abortSignal?: AbortSignal },
        ) => {
          if (command instanceof PutObjectCommand && command.input.Key) {
            await beforePut(command.input.Key, options?.abortSignal, command);
          }
          return target.send(command, options);
        };
      }
      return Reflect.get(target, prop, target) as unknown;
    },
  });
}

it('two successive takeovers share one pending PUT and the third runner waits', async () => {
  const t = await target('pending-put-takeovers');
  const snapshot = await t.snapshot('source');
  const submitted: string[] = [];
  let releasePut!: () => void;
  const allowLanding = new Promise<void>((resolve) => {
    releasePut = resolve;
  });
  let enteredPut!: () => void;
  const putInFlight = new Promise<void>((resolve) => {
    enteredPut = resolve;
  });
  const client = probePuts(t.s3.client, async (key) => {
    submitted.push(key);
    if (submitted.length === 1) {
      enteredPut();
      await allowLanding;
    }
  });
  t.deps.aws.s3 = () => client;
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  const old = t.run(snapshot, ...t.backup);
  try {
    await putInFlight;
    const id = t.runId();
    const ledger = postgres.ledger();
    const key = must(submitted[0]);
    const pending = must((await ledger.entries(id)).find((entry) => entry.store === 'blob'));
    const retry = new Date(applyAt + PUT_SETTLE_MS).toISOString();
    expect(Date.parse(must(pending.putSentAt))).toBe(applyAt);
    const firstFence = must(await ledger.run(id)).writeFence;
    const oldLock = await t.store.kvGet(MIGRATION_LOCK_KEY);
    expect(await t.store.kvDeleteIf(MIGRATION_LOCK_KEY, oldLock)).toBe(true);
    expect(await t.run(snapshot, '--resume', id)).toBe(2);
    expect(must(await ledger.run(id)).writeFence).toBe(firstFence + 1);
    expect(await t.run(snapshot, '--resume', id)).toBe(2);
    expect(await t.store.kvGet(MIGRATION_LOCK_TOKEN_KEY)).toEqual({ token: firstFence + 2 });
    expect(submitted).toEqual([key]);
    expect(errors).toHaveBeenLastCalledWith(expect.stringContaining(`Retry at or after ${retry}`));
    expect(await t.store.blobVersions(key)).toHaveLength(0);

    releasePut();
    expect(await old).toBe(2);
    expect(submitted).toEqual([key]);
    const landed = must(await t.store.blobGet(key));
    expect(landed.writeId).toBe(pending.writeId);
    expect(await t.store.blobVersions(key)).toHaveLength(1);

    expect(await t.run(snapshot, '--resume', id)).toBe(0);
    expect(await t.store.blobGet(key)).toEqual(landed);
    expect((await ledger.entries(id)).find((entry) => entry.seq === pending.seq)).toMatchObject({
      status: 'done',
      versionId: landed.versionId,
    });
  } finally {
    releasePut();
    await old;
    errors.mockRestore();
  }
});

it('replays an absent PUT a day later using the recorded plan', async () => {
  const t = await target('pending-put-expiry');
  const snapshot = await t.snapshot('source', 'First', [first]);
  const submitted: string[] = [];
  const client = probePuts(t.s3.client, (key, signal) => {
    submitted.push(key);
    expect(signal).toBeInstanceOf(AbortSignal);
    if (submitted.length === 1) {
      return Promise.reject(Object.assign(new Error('PUT timed out'), { name: 'TimeoutError' }));
    }
    return Promise.resolve();
  });
  t.deps.aws.s3 = () => client;
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    expect(await t.run(snapshot, ...t.backup)).toBe(2);
    const id = t.runId();
    const ledger = postgres.ledger();
    const key = must(submitted[0]);
    const entry = must((await ledger.entries(id)).find((e) => e.store === 'blob'));
    expect(entry.status).toBe('ambiguous');
    databaseTime = applyAt + PUT_SETTLE_MS - 1;
    expect(await t.run(snapshot, '--resume', id)).toBe(2);
    expect(submitted).toEqual([key]);
    expect(errors).toHaveBeenLastCalledWith(
      expect.stringContaining(
        `Retry at or after ${new Date(applyAt + PUT_SETTLE_MS).toISOString()}`,
      ),
    );

    databaseTime = applyAt + 24 * 60 * 60_000;
    const before = t.s3.calls().length;
    expect(await t.run(snapshot, '--resume', id)).toBe(0);
    const replayed = (await ledger.entries(id)).find((e) => e.seq === entry.seq);
    expect(replayed?.status).toBe('done');
    expect(replayed?.expiredPuts).toBeUndefined();
    const calls = t.s3.calls().slice(before);
    const check = calls.findIndex(
      ({ command, input }) =>
        command === 'ListObjectVersionsCommand' && (input as { Prefix?: string }).Prefix === key,
    );
    expect(check).toBeGreaterThanOrEqual(0);
    expect(submitted.filter((submittedKey) => submittedKey === key)).toEqual([key, key]);
    expect(await t.store.blobVersions(key)).toHaveLength(1);
    expect(await t.store.kvGet(MIGRATION_LOCK_KEY)).toBeNull();
    expect(await t.undo('--run', id, '--dry-run')).toBe(0);
  } finally {
    databaseTime = applyAt;
    errors.mockRestore();
  }
});

it('blocks every writer and maintenance off while another run has an expired but unlisted PUT', async () => {
  const t = await target('other-run-expired', false);
  const snapshot = await t.snapshot('source', 'First', [first]);
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    expect(await t.run(snapshot, ...t.backup)).toBe(2);
    expect(errors).toHaveBeenLastCalledWith(expect.stringContaining('Enable maintenance'));
    postgres.failQueries(() => true);
    expect(await t.maintenance('on')).toBe(0);
    postgres.failQueries(() => false);
    let firstPut = true;
    t.deps.aws.s3 = () =>
      probePuts(t.s3.client, () => {
        if (!firstPut) return Promise.resolve();
        firstPut = false;
        return Promise.reject(Object.assign(new Error('PUT timed out'), { name: 'TimeoutError' }));
      });
    expect(await t.run(snapshot, ...t.backup)).toBe(2);
    const id = t.runId();
    const ledger = postgres.ledger();
    const entry = must((await ledger.entries(id)).find((e) => e.putSentAt));
    const fence = must(await ledger.run(id)).writeFence;
    databaseTime += PUT_SETTLE_MS;

    const before = t.s3.calls().filter(({ command }) => command === 'PutObjectCommand');
    expect(await t.run(snapshot, ...t.backup)).toBe(2);
    expect(errors).toHaveBeenLastCalledWith(
      expect.stringContaining(`Run ${id} still has an unresolved S3 PUT`),
    );
    expect(await t.undo('--run', id)).toBe(2);
    expect(await t.maintenance('off')).toBe(2);
    expect(await t.store.kvGet(MIGRATION_MAINTENANCE_KEY)).toEqual({ enabled: true });
    expect(
      await ledger.finish(id, { ...(await ledger.counts(id)), status: 'completed' }, fence),
    ).toBe(false);
    expect(t.s3.calls().filter(({ command }) => command === 'PutObjectCommand')).toEqual(before);

    expect(await t.maintenance('settle')).toBe(0);
    expect((await ledger.entries(id)).find((e) => e.seq === entry.seq)).toMatchObject({
      status: 'not-applied',
      putSettled: true,
      putReplayReady: true,
    });
    expect(await t.maintenance('off')).toBe(0);
    expect(await t.store.kvGet(MIGRATION_MAINTENANCE_KEY)).toBeNull();
    expect(await t.run(snapshot, '--resume', id)).toBe(2);
    expect(await t.maintenance('on')).toBe(0);
    expect(await t.run(snapshot, '--resume', id)).toBe(0);
  } finally {
    postgres.failQueries(() => false);
    databaseTime = applyAt;
    errors.mockRestore();
  }
});

it('records a never-dispatched receipt when the final fence check fails after the send mark', async () => {
  const t = await target('sent-mark-before-fence-loss');
  const snapshot = await t.snapshot('source', 'First', [first]);
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  let cut = false;
  postgres.failQueries(async (sql) => {
    if (!cut && sql.includes('SET put_sent_at = clock_timestamp()')) {
      cut = true;
      const oldLock = await t.store.kvGet(MIGRATION_LOCK_KEY);
      expect(await t.store.kvDeleteIf(MIGRATION_LOCK_KEY, oldLock)).toBe(true);
    }
    return false;
  });
  try {
    expect(await t.run(snapshot, ...t.backup)).toBe(2);
    const id = t.runId();
    const ledger = postgres.ledger();
    const attempt = must((await ledger.entries(id)).find((e) => e.putAttemptId));
    expect(attempt).toMatchObject({ status: 'not-applied', putNeverDispatched: true });
    expect(Date.parse(must(attempt.putSentAt))).toBe(applyAt);
    expect(await ledger.pendingPutRun()).toBeNull();
    expect(t.s3.calls().some(({ command }) => command === 'PutObjectCommand')).toBe(false);
    expect(await t.undo('--run', id, '--dry-run')).toBe(0);
    expect(await t.run(snapshot, '--resume', id)).toBe(0);
    expect((await ledger.entries(id)).find((e) => e.seq === attempt.seq)).toMatchObject({
      status: 'not-applied',
      putSettled: true,
    });
  } finally {
    postgres.failQueries(() => false);
    errors.mockRestore();
  }
});

it.each(['resume', 'rollback'] as const)(
  'allows %s immediately when the send mark commits but its response is lost',
  async (recovery) => {
    const t = await target(`lost-send-mark-${recovery}`);
    const snapshot = await t.snapshot('source', 'First', [first]);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    let sendClient: RDSDataClient | undefined;
    const receiptClients: RDSDataClient[] = [];
    postgres.loseResponses((sql, _values, client) => {
      if (!sendClient && sql.includes('SET put_sent_at = clock_timestamp()')) {
        sendClient = client;
        return true;
      }
      if (!sql.includes('SET put_never_dispatched = true')) return false;
      receiptClients.push(client);
      // Also lose the first receipt response after its UPDATE commits.
      return receiptClients.length === 1;
    });
    try {
      expect(await t.run(snapshot, ...t.backup)).toBe(2);
      const id = t.runId();
      const ledger = postgres.ledger();
      expect(sendClient).toBeDefined();
      expect(receiptClients).toHaveLength(2);
      expect(new Set([sendClient, ...receiptClients]).size).toBe(3);
      const attempt = must((await ledger.entries(id)).find((e) => e.putAttemptId));
      expect(attempt).toMatchObject({ status: 'not-applied', putNeverDispatched: true });
      expect(Date.parse(must(attempt.putSentAt))).toBe(databaseTime);
      expect(await ledger.pendingPutRun()).toBeNull();
      expect(t.s3.calls().some(({ command }) => command === 'PutObjectCommand')).toBe(false);
      if (recovery === 'resume') {
        expect(await t.run(snapshot, '--resume', id)).toBe(0);
        expect((await ledger.entries(id)).find((e) => e.seq === attempt.seq)).toMatchObject({
          status: 'not-applied',
          putSettled: true,
        });
      } else {
        expect(await t.undo('--run', id)).toBe(0);
        expect(await t.store.kvGet(`posts/${first}`)).toBeNull();
        expect(await t.store.blobGet(attempt.key)).toBeNull();
      }
    } finally {
      postgres.loseResponses(() => false);
      errors.mockRestore();
    }
  },
);

it('blocks an apply on an expired attempt retained by a previously completed replay', async () => {
  const t = await target('older-completed-replay');
  const snapshot = await t.snapshot('source', 'First', [first]);
  expect(await t.run(snapshot, ...t.backup)).toBe(0);
  const earlier = t.runId();
  const old = must((await postgres.ledger().entries(earlier)).find((e) => e.store === 'blob'));
  // Older builds recorded a replay without settling the displaced attempt.
  await postgres.pg.query(
    "UPDATE migration_writes SET put_expired_attempts = ARRAY['older-attempt'], put_legacy_recheck_at = $3 WHERE run_id = $1 AND seq = $2",
    [earlier, old.seq, new Date(applyAt).toISOString()],
  );
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    databaseTime += PUT_SETTLE_MS;
    const previous = await t.store.blobVersions(old.key);
    expect(await t.run(snapshot, ...t.backup)).toBe(2);
    expect(errors).toHaveBeenLastCalledWith(
      expect.stringContaining(`Run ${earlier} still has an unresolved S3 PUT`),
    );
    expect(await t.store.blobVersions(old.key)).toEqual(previous);
    expect(await t.maintenance('settle')).toBe(0);
    expect(await t.run(snapshot, ...t.backup)).toBe(0);
    expect(await t.store.blobVersions(old.key)).toEqual(previous);
  } finally {
    databaseTime = applyAt;
    errors.mockRestore();
  }
});

it('refuses to send changed bytes under the expired PUT intent', async () => {
  const t = await target('expired-put-changed-plan');
  const snapshot = await t.snapshot('source', 'First', [first]);
  let sent = 0;
  t.deps.aws.s3 = () =>
    probePuts(t.s3.client, () => {
      sent++;
      return Promise.reject(Object.assign(new Error('PUT timed out'), { name: 'TimeoutError' }));
    });
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    expect(await t.run(snapshot, ...t.backup)).toBe(2);
    const id = t.runId();
    const entries = await postgres.ledger().entries(id);
    const pending = must(entries.find((entry) => entry.putSentAt));
    await postgres.pg.query(
      "UPDATE migration_writes SET intent = jsonb_set(intent, '{sha256}', to_jsonb($3::text)) WHERE run_id = $1 AND seq = $2",
      [id, pending.seq, 'different-planned-hash'],
    );
    databaseTime += PUT_SETTLE_MS;
    expect(await t.run(snapshot, '--resume', id)).toBe(2);
    expect(sent).toBe(1);
    expect(errors).toHaveBeenLastCalledWith(expect.stringContaining('different bytes'));
  } finally {
    databaseTime = applyAt;
    errors.mockRestore();
  }
});

it('resumes immediately when a takeover finds an armed PUT that was never sent', async () => {
  const t = await target('armed-put-takeover');
  const snapshot = await t.snapshot('source', 'First', [first]);
  let release!: () => void;
  const allowSend = new Promise<void>((resolve) => {
    release = resolve;
  });
  let armed!: () => void;
  const beforeSend = new Promise<void>((resolve) => {
    armed = resolve;
  });
  let paused = false;
  postgres.failQueries(async (sql) => {
    if (!paused && sql.includes('SET put_sent_at = clock_timestamp()')) {
      paused = true;
      armed();
      await allowSend;
    }
    return false;
  });
  const old = t.run(snapshot, ...t.backup);
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await beforeSend;
    const id = t.runId();
    const ledger = postgres.ledger();
    const intent = must((await ledger.entries(id)).find((entry) => entry.store === 'blob'));
    expect(intent.putAttemptId).toBeDefined();
    expect(intent.putSentAt).toBeUndefined();
    const oldLock = await t.store.kvGet(MIGRATION_LOCK_KEY);
    expect(await t.store.kvDeleteIf(MIGRATION_LOCK_KEY, oldLock)).toBe(true);
    expect(await t.run(snapshot, '--resume', id)).toBe(0);
    release();
    expect(await old).toBe(2);
    expect((await ledger.entries(id)).find((entry) => entry.seq === intent.seq)).toMatchObject({
      status: 'not-applied',
      putSettled: true,
    });
    expect(await t.store.blobVersions(intent.key)).toHaveLength(1);
  } finally {
    release();
    await old;
    postgres.failQueries(() => false);
    errors.mockRestore();
  }
});

it('verifies identical replacements after a late PUT and rolls back to the exact predecessor', async () => {
  const t = await target('identical-replayed-replacement');
  const snapshot = await t.snapshot('source', 'First', [first]);
  const key = `posts/${first}`;
  expect(await t.run(snapshot, ...t.backup)).toBe(0);
  const base = must(await t.store.blobGet(key));
  const recorded = await t.store.kvGet(key);
  const original = withoutMarker(recorded);
  expect(await t.store.kvReplace(key, recorded, original)).toBe(true);

  let release!: () => void;
  const allowLanding = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered!: () => void;
  const displaced = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const writes: PutObjectCommand[] = [];
  t.deps.aws.s3 = () =>
    probePuts(t.s3.client, async (putKey, _signal, put) => {
      if (putKey !== key) return;
      writes.push(put);
      if (writes.length === 1) {
        entered();
        await allowLanding;
      }
    });
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  const old = t.run(snapshot, ...t.backup);
  try {
    await displaced;
    const id = t.runId();
    const ledger = postgres.ledger();
    const oldLock = await t.store.kvGet(MIGRATION_LOCK_KEY);
    expect(await t.store.kvDeleteIf(MIGRATION_LOCK_KEY, oldLock)).toBe(true);
    databaseTime = applyAt + PUT_SETTLE_MS;
    // Deliver the original request after replay succeeds, just before verify.
    postgres.failQueries(async (_sql, values) => {
      if (String(values.get('intent')).includes('"commit":true')) {
        release();
        expect(await old).toBe(2);
      }
      return false;
    });
    expect(await t.run(snapshot, '--resume', id)).toBe(0);
    expect(writes.map(({ input }) => input.IfMatch)).toEqual([base.etag, base.etag]);
    expect(writes.map(({ input }) => input.Body)).toEqual([base.body, base.body]);
    const versions = await t.store.blobVersions(key);
    expect(versions.map(({ runId }) => runId)).toEqual([id, id, base.runId]);
    expect(versions.map(({ attemptId }) => attemptId).slice(0, 2)).toEqual([
      writes[0]?.input.Metadata?.[ATTEMPT_ID_METADATA],
      writes[1]?.input.Metadata?.[ATTEMPT_ID_METADATA],
    ]);
    expect(await t.store.blobGet(key)).toMatchObject({ body: base.body, runId: id });
    expect(await ledger.counts(id)).toMatchObject({ imported: 1, uncertain: 0 });

    postgres.failQueries(() => false);
    expect(await t.run(snapshot, ...t.backup)).toBe(0);
    expect(await ledger.counts(t.runId())).toMatchObject({ skipped: 1 });
    expect(await t.store.blobVersions(key)).toEqual(versions);
    expect(await t.undo('--run', id)).toBe(0);
    expect(await t.store.blobVersions(key)).toHaveLength(1);
    expect(await t.store.blobGet(key)).toEqual(base);
    expect(await t.store.kvGet(key)).toEqual(original);
  } finally {
    release();
    await old;
    postgres.failQueries(() => false);
    databaseTime = applyAt;
    errors.mockRestore();
  }
});

it.each(['displaced', 'successor'] as const)(
  'rejects different replacement bytes when the %s PUT reaches S3 first',
  async (winner) => {
    const t = await target(`different-bytes-${winner}`);
    const key = 'posts/fixture';
    const Bucket = t.bucket;
    await t.s3.client.send(new PutObjectCommand({ Bucket, Key: key, Body: 'Previous bytes' }));
    const baseline = must(await t.store.blobGet(key));
    const loser = winner === 'displaced' ? 'successor' : 'displaced';
    const first = await t.s3.client.send(
      new PutObjectCommand({
        Bucket,
        Key: key,
        Body: `Bytes from the ${winner}`,
        IfMatch: baseline.etag,
      }),
    );
    await expect(
      t.s3.client.send(
        new PutObjectCommand({
          Bucket,
          Key: key,
          Body: `Bytes from the ${loser}`,
          IfMatch: baseline.etag,
        }),
      ),
    ).rejects.toMatchObject({ $metadata: { httpStatusCode: 412 } });
    expect(await t.store.blobGet(key)).toMatchObject({ versionId: first.VersionId });
    expect(await t.store.blobVersions(key)).toHaveLength(2);
  },
);

it('rejects a displaced PUT after a successor replaces the recorded ETag', async () => {
  const t = await target('pending-put-successor-first');
  const key = `posts/${first}`;
  const snapshot = await t.snapshot('source', 'Revised', [first]);
  const seed = await t.snapshot('seed', 'First', [first]);
  expect(await t.run(seed, ...t.backup)).toBe(0);
  const base = must(await t.store.blobGet(key));
  let release!: () => void;
  const allowLanding = new Promise<void>((resolve) => {
    release = resolve;
  });
  let sent!: (put: PutObjectCommand) => void;
  const submitted = new Promise<PutObjectCommand>((resolve) => {
    sent = resolve;
  });
  t.deps.aws.s3 = () =>
    probePuts(t.s3.client, async (putKey, _signal, put) => {
      if (putKey !== key) return;
      sent(put);
      await allowLanding;
    });

  const old = t.run(snapshot, ...t.backup);
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  let successor: MigrationLock | undefined;
  try {
    const put = await submitted;
    const id = t.runId();
    const ledger = postgres.ledger();
    const entry = must((await ledger.entries(id)).find((e) => e.key === key && e.store === 'blob'));
    expect(put.input.IfMatch).toBe(base.etag);
    expect(entry.previous).toMatchObject({ etag: base.etag, versionId: base.versionId });
    const oldLock = await t.store.kvGet(MIGRATION_LOCK_KEY);
    expect(await t.store.kvDeleteIf(MIGRATION_LOCK_KEY, oldLock)).toBe(true);
    successor = await MigrationLock.acquire(t.store, {
      runId: 'successor',
      owner: 'migration',
      settleMs: 0,
    });
    await ledger.resumeApply(id, successor.token);
    const latest = await t.s3.client.send(
      new PutObjectCommand({
        Bucket: put.input.Bucket,
        Key: key,
        Body: 'Successor wrote this post.',
        IfMatch: base.etag,
      }),
    );
    release();
    expect(await old).toBe(2);
    expect((await ledger.entries(id)).find((e) => e.seq === entry.seq)).toMatchObject({
      status: 'ambiguous',
      putRefused: true,
    });
    expect(await t.store.blobGet(key)).toMatchObject({ versionId: latest.VersionId });
    expect((await t.store.blobVersions(key)).map((version) => version.versionId)).toEqual([
      latest.VersionId,
      base.versionId,
    ]);
  } finally {
    release();
    await old;
    await successor?.release();
    errors.mockRestore();
  }
});

it('reconciles a 412 when the displaced PUT landed first with the planned bytes', async () => {
  const t = await target('pending-put-displaced-first');
  const key = `posts/${first}`;
  const snapshot = await t.snapshot('source', 'First', [first]);
  let versionId: string | undefined;
  t.deps.aws.s3 = () =>
    probePuts(t.s3.client, async (putKey, _signal, put) => {
      if (putKey !== key) return;
      expect(put.input.IfNoneMatch).toBe('*');
      // Deliver the original request before the second conditional PUT reaches S3.
      versionId = (await t.s3.client.send(new PutObjectCommand(put.input))).VersionId;
    });
  expect(await t.run(snapshot, ...t.backup)).toBe(0);
  const entry = must(
    (await postgres.ledger().entries(t.runId())).find((e) => e.key === key && e.store === 'blob'),
  );
  expect(entry).toMatchObject({ status: 'done', versionId });
  expect(await t.store.blobVersions(key)).toEqual([
    expect.objectContaining({ versionId, current: true, writeId: entry.writeId }),
  ]);
  expect(
    t.s3
      .calls()
      .filter(
        ({ command, input }) =>
          command === 'PutObjectCommand' && (input as { Key?: string }).Key === key,
      ),
  ).toHaveLength(2);
});

it('keeps a 412 outcome uncertain when the current write ID has different bytes', async () => {
  const t = await target('pending-put-displaced-wrong-bytes');
  const key = `posts/${first}`;
  const snapshot = await t.snapshot('source', 'First', [first]);
  t.deps.aws.s3 = () =>
    probePuts(t.s3.client, async (putKey, _signal, put) => {
      if (putKey !== key) return;
      await t.s3.client.send(new PutObjectCommand({ ...put.input, Body: 'Different bytes' }));
    });
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    expect(await t.run(snapshot, ...t.backup)).toBe(2);
    const entry = must(
      (await postgres.ledger().entries(t.runId())).find((e) => e.key === key && e.store === 'blob'),
    );
    expect(entry).toMatchObject({ status: 'ambiguous', putRefused: true });
    expect(await t.store.blobVersions(key)).toHaveLength(1);
    expect(errors).toHaveBeenLastCalledWith(expect.stringContaining('different bytes'));
  } finally {
    errors.mockRestore();
  }
});

it.each([
  ['listing', ListObjectVersionsCommand],
  ['HEAD', HeadObjectCommand],
  ['GET', GetObjectCommand],
] as const)(
  'releases the migration lock when a settlement %s reaches its deadline',
  async (read, ReadCommand) => {
    const t = await target(`pending-put-read-deadline-${read.toLowerCase()}`);
    const snapshot = await t.snapshot('source', 'First', [first]);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const controller = new AbortController();
    let stallReads = false;
    const deadline = vi
      .spyOn(AbortSignal, 'timeout')
      .mockImplementation((ms) =>
        stallReads && ms === S3_REQUEST_TIMEOUT_MS ? controller.signal : timeout(ms),
      );
    let displaced: PutObjectCommand | undefined;
    t.deps.aws.s3 = () =>
      probePuts(t.s3.client, (_key, _signal, put) => {
        displaced = put;
        return Promise.reject(Object.assign(new Error('PUT timed out'), { name: 'TimeoutError' }));
      });
    try {
      expect(await t.run(snapshot, ...t.backup)).toBe(2);
      const id = t.runId();
      const put = must(displaced);
      const key = put.input.Key;
      await t.s3.client.send(new PutObjectCommand(put.input));
      let stalled = false;
      t.deps.aws.s3 = () =>
        new Proxy(t.s3.client, {
          get(client, prop) {
            if (prop !== 'send') return Reflect.get(client, prop, client) as unknown;
            return async (
              command: Parameters<S3Client['send']>[0],
              options?: { abortSignal?: AbortSignal },
            ) => {
              if (command instanceof ReadCommand) {
                const readKey =
                  command instanceof ListObjectVersionsCommand
                    ? command.input.Prefix
                    : command.input.Key;
                if (readKey === key) {
                  stalled = true;
                  expect(options?.abortSignal).toBe(controller.signal);
                  controller.abort();
                  // The wrapper also has to release the lock if the SDK ignores the signal.
                  return new Promise(() => {});
                }
              }
              return client.send(command, options);
            };
          },
        });
      stallReads = true;
      expect(await t.run(snapshot, '--resume', id)).toBe(2);
      expect(stalled).toBe(true);
      expect(errors).toHaveBeenLastCalledWith(
        expect.stringContaining('read deadline. Retry with --resume'),
      );
      expect(await t.store.kvGet(MIGRATION_LOCK_KEY)).toBeNull();
      const pending = must(
        (await postgres.ledger().entries(id)).find((e) => e.key === key && e.store === 'blob'),
      );
      expect(pending.status).toBe('ambiguous');
      expect(pending.putSettled).toBeUndefined();
    } finally {
      deadline.mockRestore();
      errors.mockRestore();
    }
  },
);

it('a late fence-loss handler cannot undo a successor’s confirmed outcome or completed run', async () => {
  const t = await target('late-fence-outcome');
  const snapshot = await t.snapshot('source', 'First', [first]);
  const key = `posts/${first}`;
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  let releaseLate!: () => void;
  const waitForCommit = new Promise<void>((resolve) => {
    releaseLate = resolve;
  });
  let lateStarted!: () => void;
  const waiting = new Promise<void>((resolve) => {
    lateStarted = resolve;
  });
  let late: Promise<void> | undefined;
  try {
    let pageSeq = 0;
    postgres.failQueries((_sql, values) => {
      if (String(values.get('intent')).includes(`"store":"blob","key":"${key}"`))
        pageSeq = Number(values.get('seq'));
      return values.has('outcome') && values.get('seq') === pageSeq;
    });
    expect(await t.run(snapshot, ...t.backup)).toBe(2);
    const id = t.runId();
    const ledger = postgres.ledger();
    const oldFence = must(await ledger.run(id)).writeFence;
    const oldJournal = await ledger.journal(id, oldFence);
    const page = must(await t.store.blobGet(key));
    postgres.failQueries(async (_sql, values) => {
      if (
        values.has('outcome') &&
        values.get('fence') === oldFence &&
        values.get('status') === 'ambiguous'
      ) {
        lateStarted();
        await waitForCommit;
      }
      return false;
    });
    late = oldJournal.outcome(pageSeq, 'ambiguous', {
      versionId: page.versionId,
      reason: 'Migration fence lost after the S3 PUT',
    });
    await waiting;
    expect(await t.run(snapshot, '--resume', id)).toBe(0);
    const committed = must(await ledger.run(id));
    expect(committed.status).toBe('completed');
    expect(committed.writeFence).toBeGreaterThan(oldFence);
    expect(await t.store.kvGet(key)).toMatchObject({ state: 'live' });
    const confirmed = (await ledger.entries(id)).find((e) => e.seq === pageSeq);
    expect(confirmed).toMatchObject({ status: 'done', versionId: page.versionId });

    releaseLate();
    await late;
    expect(
      await ledger.finish(id, { ...(await ledger.counts(id)), status: 'interrupted' }, oldFence),
    ).toBe(false);
    const currentJournal = await ledger.journal(id, committed.writeFence);
    await currentJournal.outcome(pageSeq, 'ambiguous', { reason: 'late duplicate' });
    expect((await ledger.entries(id)).find((e) => e.seq === pageSeq)).toEqual(confirmed);
    expect(await ledger.run(id)).toEqual(committed);
    expect(await ledger.counts(id)).toMatchObject({ imported: 1, uncertain: 0 });
  } finally {
    releaseLate();
    await late;
    postgres.failQueries(() => false);
    errors.mockRestore();
  }
});

it('imports A, B, then A and skips only the currently confirmed source hash', async () => {
  const t = await target('current-hash');
  const a = await t.snapshot('a', 'First', [first]);
  const b = await t.snapshot('b', 'Second', [first]);
  const key = `posts/${first}`;
  expect(await t.run(a, ...t.backup)).toBe(0);
  const initial = must(await t.store.blobGet(key));
  expect(await t.run(b, ...t.backup)).toBe(0);
  expect(must(await t.store.blobGet(key)).body).not.toEqual(initial.body);
  expect(await t.run(a, ...t.backup)).toBe(0);
  const current = must(await t.store.blobGet(key));
  expect(current.body).toEqual(initial.body);
  expect(current.versionId).not.toBe(initial.versionId);
  expect(await t.run(a, ...t.backup)).toBe(0);
  expect(await postgres.ledger().counts(t.runId())).toMatchObject({ skipped: 1, imported: 0 });
  expect(await t.store.blobGet(key)).toEqual(current);
  expect(await t.store.blobReplace(key, current.etag, current.body, {})).not.toBeNull();
  const edited = await t.store.blobGet(key);
  expect(await t.run(a, ...t.backup)).toBe(1);
  expect(await t.store.blobGet(key)).toEqual(edited);
});

it.each([
  'author edit',
  'page version',
  'content version',
  'index edit',
  'interleaved page version',
  'interleaved delete marker',
] as const)('rollback keeps the whole post after a later %s', async (edit) => {
  const name = `undo-${edit.replaceAll(' ', '-')}`;
  const t = await target(name);
  const before = await t.snapshot('a', 'First', [first]);
  const after = await t.snapshot('b', 'Second', [first]);
  expect(await t.run(before, ...t.backup)).toBe(0);
  expect(await t.run(after, ...t.backup)).toBe(0);
  const id = t.runId();
  const key = `posts/${first}`;
  const content = `content/${first}.json`;
  const index = userPostKey('x-100100', first);
  const value = (await t.store.kvGet(key)) as Record<string, unknown>;
  if (edit === 'author edit') {
    expect(await t.store.kvReplace(key, value, { ...value, title: 'A later author edit' })).toBe(
      true,
    );
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await t.undo('--run', id, '--include-changed')).toBe(64);
    } finally {
      errors.mockRestore();
    }
  } else if (edit === 'index edit') {
    const entry = (await t.store.kvGet(index)) as Record<string, unknown>;
    expect(
      await t.store.kvReplace(index, entry, { ...entry, createdAt: '2020-07-21T00:00:00Z' }),
    ).toBe(true);
  } else {
    const changed = edit === 'content version' ? content : key;
    const blob = must(await t.store.blobGet(changed));
    if (edit === 'interleaved delete marker') {
      await t.s3.client.send(new DeleteObjectCommand({ Bucket: t.bucket, Key: key }));
      expect(await t.store.blobCreate(key, blob.body, { runId: id })).not.toBeNull();
    } else {
      expect(await t.store.blobReplace(changed, blob.etag, blob.body, {})).not.toBeNull();
      if (edit === 'interleaved page version') {
        expect(await t.store.blobReplace(key, blob.etag, blob.body, { runId: id })).not.toBeNull();
      }
    }
  }
  const record = await t.store.kvGet(key);
  const pageVersions = await t.store.blobVersions(key);
  const contentVersions = await t.store.blobVersions(content);
  const indexBefore = await t.store.kvGet(index);
  expect(await t.undo('--run', id)).toBe(3);
  expect(t.lines).toContain(`  kept kv ${key}`);
  expect(await t.store.kvGet(key)).toEqual(record);
  expect(await t.store.blobVersions(key)).toEqual(pageVersions);
  expect(await t.store.blobVersions(content)).toEqual(contentVersions);
  expect(await t.store.kvGet(index)).toEqual(indexBefore);
});

it('resumes after an uncertain write without overwriting or rolling back the uncertain post', async () => {
  const t = await target('resume');
  const snapshot = await t.snapshot('source');
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    // The first DynamoDB claim lands. Postgres loses the outcome.
    postgres.failQueries((_sql, values) => values.has('outcome'));
    expect(await t.run(snapshot, ...t.backup)).toBe(2);
    const id = t.runId();
    expect(errors).toHaveBeenLastCalledWith(expect.stringContaining('No further target writes'));
    const key = `posts/${first}`;
    const claimed = (await t.store.kvGet(key)) as Record<string, unknown>;
    expect(claimed).toMatchObject({ state: 'publishing' });
    const edited = { ...claimed, title: 'A later edit obscures the original outcome' };
    expect(await t.store.kvReplace(key, claimed, edited)).toBe(true);
    expect(await t.store.kvGet(`posts/${second}`)).toBeNull();
    postgres.failQueries(() => false);
    expect(await t.run(snapshot, '--resume', id)).toBe(1);
    expect(await t.store.kvGet(`posts/${first}`)).toEqual(edited);
    expect(await t.store.kvGet(`posts/${second}`)).toMatchObject({ state: 'live' });
    expect(await postgres.ledger().counts(id)).toMatchObject({
      expected: 2,
      imported: 1,
      uncertain: 1,
    });
    expect(await t.undo('--run', id)).toBe(3);
    expect(t.lines).toContain(`  manual review required for post ${first}`);
    expect(await t.store.kvGet(`posts/${first}`)).toEqual(edited);
    expect(await t.store.kvGet(`posts/${second}`)).toBeNull();
    expect(await t.store.blobGet(`posts/${second}`)).toBeNull();
  } finally {
    postgres.failQueries(() => false);
    errors.mockRestore();
  }
});

it('resumes rollback after the target reverted but its ledger checkpoint failed', async () => {
  const t = await target('rollback-resume');
  const snapshot = await t.snapshot('source', 'First', [first]);
  expect(await t.run(snapshot, ...t.backup)).toBe(0);
  const original = t.runId();
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    postgres.failQueries((sql) => sql.includes('WITH restored AS'));
    expect(await t.undo('--run', original)).toBe(2);
    const stopped = t.runId();
    expect(await t.store.kvGet(`posts/${first}`)).toBeNull();
    expect(await t.store.blobGet(`posts/${first}`)).toBeNull();
    postgres.failQueries(() => false);
    expect(await t.undo('--run', original, '--resume', stopped)).toBe(0);
    expect(await postgres.ledger().counts(stopped)).toMatchObject({ imported: 1, skipped: 0 });
    expect(await t.run(snapshot, ...t.backup)).toBe(0);
    expect(await postgres.ledger().counts(t.runId())).toMatchObject({ imported: 1, skipped: 0 });
  } finally {
    postgres.failQueries(() => false);
    errors.mockRestore();
  }
});

it('grants the dashboard only migration summaries and the migrator only ledger tables', async () => {
  const perms = await postgres.pg.query(`SELECT
    has_table_privilege('longtweet_admin', 'migration_run_summaries', 'select') AS summary,
    has_table_privilege('longtweet_admin', 'migration_ledger', 'select') AS admin_posts,
    has_table_privilege('longtweet_admin', 'migration_runs', 'update') AS admin_writes,
    has_table_privilege('longtweet_ingest', 'migration_runs', 'select') AS ingest_reads,
    has_table_privilege('longtweet_migration', 'owner_state', 'select') AS migration_credentials,
    has_table_privilege('longtweet_migration', 'migration_ledger', 'insert') AS migration_posts`);
  expect(perms.rows).toEqual([
    {
      summary: true,
      admin_posts: false,
      admin_writes: false,
      ingest_reads: false,
      migration_credentials: false,
      migration_posts: true,
    },
  ]);
});

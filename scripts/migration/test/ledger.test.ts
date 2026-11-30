import { writeFile } from 'node:fs/promises';
import { DynamoDBClient, DescribeBackupCommand } from '@aws-sdk/client-dynamodb';
import { RDSClient, DescribeDBClusterSnapshotsCommand } from '@aws-sdk/client-rds';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeAll, expect, it, vi } from 'vitest';
import path from 'node:path';
import { readMigrationRuns } from '../../../src/server/owner-db/migration-runs';
import { fakeDynamo, fakeS3 } from '../../../tests/aws-fakes';
import { migrateCli } from '../cli/migrate';
import { rollbackCli } from '../cli/rollback';
import { verifyBackups } from '../load/backups';
import { awsStore } from '../load/store';
import { LocalSnapshot } from '../snapshot/store';
import { must } from '../util/common';
import { legacyPostHtml } from './fixtures/legacy-template';
import { writeLegacyBucket } from './fixtures/generate';
import { tempDir } from './helpers';
import { ledgerDb } from './ledger-db';

const region = 'us-east-1';
const account = '123456789012';
const cluster = `arn:aws:rds:${region}:${account}:cluster:fixture-owner`;
const snapshotDate = '2020-07-20T00:00:00.000Z';
const first = 'AaLedger1';
const second = 'BbLedger2';
let postgres: Awaited<ReturnType<typeof ledgerDb>>;

beforeAll(async () => {
  postgres = await ledgerDb();
}, 15_000);

async function target(label: string) {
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
  ddbStub.on(DescribeBackupCommand, { BackupArn: proof.dynamodb }).resolves({
    BackupDescription: {
      BackupDetails: {
        BackupArn: proof.dynamodb,
        BackupName: 'fixture-ddb-backup',
        BackupCreationDateTime: new Date(),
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
  rdsStub
    .on(DescribeDBClusterSnapshotsCommand, { DBClusterSnapshotIdentifier: proof.aurora })
    .resolves({
      DBClusterSnapshots: [
        {
          DBClusterSnapshotIdentifier: proof.aurora,
          DBClusterSnapshotArn: `arn:aws:rds:${region}:${account}:cluster-snapshot:${proof.aurora}`,
          DBClusterIdentifier: 'fixture-owner',
          SnapshotType: 'manual',
          Status: 'available',
        },
      ],
    });
  const config = path.join(dir, 'target.json');
  await writeFile(
    config,
    JSON.stringify({ table, bucket, region, ledger: { cluster, secret: 'fixture' } }),
  );
  const targetArgs = ['--target', `config:${config}`];
  const aws = { dynamo: () => dynamo.client, s3: () => s3.client };
  const lines: string[] = [];
  const deps = {
    aws,
    ledger: postgres.ledger,
    lockSettleMs: 0,
    log: (line: string) => lines.push(line),
    verifyBackups: (spec: Parameters<typeof verifyBackups>[0], supplied: typeof proof) =>
      verifyBackups(spec, supplied, { dynamo: backupClient, rds }),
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
  return {
    dynamo,
    s3,
    ddbStub,
    rdsStub,
    proof,
    backup,
    deps,
    snapshot,
    run,
    runId,
    lines,
    targetArgs,
    store: awsStore(table, bucket, region, aws),
    undo: (...opts: string[]) => rollbackCli([...targetArgs, ...opts], deps),
  };
}

it('records a dry-run plan in a single ledger row with no target writes', async () => {
  const t = await target('dry');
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
  const t = await target('backup');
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

it('resumes after an uncertain write without overwriting or rolling back the uncertain post', async () => {
  const t = await target('resume');
  const snapshot = await t.snapshot('source');
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    // The first DynamoDB claim lands. Postgres loses the outcome.
    postgres.failQueries((sql) => sql.includes('UPDATE migration_writes'));
    expect(await t.run(snapshot, ...t.backup)).toBe(2);
    const id = t.runId();
    expect(errors).toHaveBeenLastCalledWith(expect.stringContaining('No further target writes'));
    const claimed = await t.store.kvGet(`posts/${first}`);
    expect(claimed).toMatchObject({ state: 'publishing' });
    expect(await t.store.kvGet(`posts/${second}`)).toBeNull();
    postgres.failQueries(() => false);
    expect(await t.run(snapshot, '--resume', id)).toBe(1);
    expect(await t.store.kvGet(`posts/${first}`)).toEqual(claimed);
    expect(await t.store.kvGet(`posts/${second}`)).toMatchObject({ state: 'live' });
    expect(await postgres.ledger().counts(id)).toMatchObject({
      expected: 2,
      imported: 1,
      uncertain: 1,
    });
    expect(await t.undo('--run', id)).toBe(3);
    expect(t.lines).toContain(`  manual review required for post ${first}`);
    expect(await t.store.kvGet(`posts/${first}`)).toEqual(claimed);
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

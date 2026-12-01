import assert from 'node:assert/strict';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import {
  assertPlainBucketName,
  assertPlainTableName,
  checkTarget,
  describeTarget,
  openTarget,
  resolveTarget,
} from '../load/target';
import { fakeDynamo, fakeS3 } from '../../../tests/aws-fakes';
import { migrateCli } from '../cli/migrate';
import { maintenanceCli } from '../cli/maintenance';
import { rollbackCli } from '../cli/rollback';
import { MIGRATION_LOCK_TOKEN_KEY } from '../../../src/server/maintenance';
import { MigrationLock } from '../load/lock';
import { awsStore, WRITE_ID_METADATA } from '../load/store';
import { must } from '../util/common';
import { addObjects, legacyBucketSnapshot, tempDir } from './helpers';

import { backupFlags, testLedgerDeps } from './ledger-db';
import { LocalSnapshot, publishSnapshot } from '../snapshot/store';
import { legacyPostHtml } from './fixtures/legacy-template';

const region = 'us-east-1';
const account = '123456789012';
const ledger = {
  cluster: `arn:aws:rds:${region}:${account}:cluster:staging-fixture`,
  secret: `arn:aws:secretsmanager:${region}:${account}:secret:staging-fixture`,
};
const tableArn = (table: string) => `arn:aws:dynamodb:${region}:${account}:table/${table}`;
const cfn = new CloudFormationClient({ region });
const cfnMock = mockClient(cfn);

function outputs(table: string, bucket: string, cluster = ledger.cluster) {
  cfnMock.reset();
  cfnMock.on(DescribeStacksCommand, { StackName: 'LongTweet-staging' }).resolves({
    Stacks: [
      {
        StackName: 'LongTweet-staging',
        StackId: `arn:aws:cloudformation:${region}:${account}:stack/LongTweet-staging/fixture`,
        CreationTime: new Date(),
        StackStatus: 'UPDATE_COMPLETE',
        Outputs: [
          { OutputKey: 'TableName', OutputValue: table },
          { OutputKey: 'BucketName', OutputValue: bucket },
          { OutputKey: 'TableArn', OutputValue: tableArn(table) },
          { OutputKey: 'OwnerMigrationClusterArn', OutputValue: cluster },
          { OutputKey: 'OwnerMigrationSecretArn', OutputValue: ledger.secret },
        ],
      },
    ],
  });
}

const deps = { cloudFormation: () => cfn };

describe('target allowlist', () => {
  it('takes the table and bucket from the stack outputs, by exact name', async () => {
    outputs('LongTweet-staging-Table123', 'longtweet-staging-sitebucket-abc123');
    const spec = await resolveTarget('stage:staging', deps);
    assert.deepEqual(spec, {
      kind: 'aws',
      from: 'stack-outputs',
      stage: 'staging',
      table: 'LongTweet-staging-Table123',
      tableArn: tableArn('LongTweet-staging-Table123'),
      ledger,
      bucket: 'longtweet-staging-sitebucket-abc123',
      region: 'us-east-1',
    });
    await checkTarget(spec, deps);
    assert.equal(
      describeTarget(spec),
      'aws:us-east-1:dynamodb/LongTweet-staging-Table123+s3/longtweet-staging-sitebucket-abc123',
    );
  });

  it('refuses a run manifest whose names no longer match the stack outputs', async () => {
    outputs('LongTweet-staging-Table123', 'longtweet-staging-sitebucket-abc123');
    const spec = await resolveTarget('stage:staging', deps);
    outputs('LongTweet-staging-Table999', 'longtweet-staging-sitebucket-abc123');
    await assert.rejects(openTarget(spec, deps), /now outputs/);
    // Until the storage adapters have conditional writes, an AWS target is refused outright.
    outputs('LongTweet-staging-Table999', 'longtweet-staging-sitebucket-abc123');
    const respec = await resolveTarget('stage:staging', deps);
    const opened = await openTarget(respec, { ...deps, readOnly: true });
    assert.equal(opened.store.kind, 'aws');
    await assert.rejects(opened.store.kvCreate('posts/x', {}), /read-only/);
  });

  it('refuses stack outputs that point at legacy resources, ARNs or aliases', async () => {
    outputs('longtweet-posts', 'longtweet-staging-sitebucket-abc123');
    await assert.rejects(resolveTarget('stage:staging', deps), /legacy stack/);
    outputs('arn:aws:dynamodb:us-east-1:123456789012:table/longtweet-posts', 'b-ok-bucket');
    await assert.rejects(resolveTarget('stage:staging', deps), /ARNs/);
    outputs('LongTweet-staging-Table123', 'my-ap-abcdefgh1234567890123456789-s3alias');
    await assert.rejects(resolveTarget('stage:staging', deps), /alias/);
  });

  it('resolves config from one stage and rejects mixed resources before contacting AWS', async () => {
    const file = path.join(await tempDir('cfg'), 'target.json');
    outputs('staging-table', 'staging-bucket');
    await writeFile(file, JSON.stringify({ stage: 'staging', region }));
    assert.deepEqual(
      await resolveTarget(`config:${file}`, deps),
      await resolveTarget('stage:staging', deps),
    );
    cfnMock.resetHistory();
    await writeFile(
      file,
      JSON.stringify({
        stage: 'staging',
        table: 'production-table',
        bucket: 'production-bucket',
        ledger,
      }),
    );
    await assert.rejects(resolveTarget(`config:${file}`, deps), /accepts only a stage/);
    assert.equal(cfnMock.calls().length, 0);
    outputs('staging-table', 'staging-bucket', `arn:aws:rds:${region}:999999999999:cluster:other`);
    await assert.rejects(resolveTarget('stage:staging', deps), /outside its account/);
  });

  it('refuses any other kind of target', async () => {
    await assert.rejects(resolveTarget('aws'), /unknown --target/);
    await assert.rejects(resolveTarget('s3://longtweet.io'), /unknown --target/);
  });

  it('accepts only plain names', () => {
    for (const bad of [
      'longtweet.io',
      'LongTweet.IO',
      'arn:aws:s3:::longtweet.io',
      'arn:aws:s3:us-east-1:123456789012:accesspoint/ap',
      'my-ap-abcdefgh1234567890123456789-s3alias',
      'my-olap-abc--ol-s3',
      'bucket--use1-az4--x-s3',
      'mrap.mrap',
      '192.168.1.1',
      'a..b',
      'UPPER',
    ]) {
      assert.throws(() => assertPlainBucketName(bad), /refusing/, bad);
    }
    assertPlainBucketName('longtweet-staging-snapshots');
    for (const bad of [
      'longtweet-posts',
      'LONGTWEET-USERS',
      'longtweet-login',
      'arn:aws:dynamodb:us-east-1:1:table/x',
      'a/b',
    ]) {
      assert.throws(() => assertPlainTableName(bad), /refusing/, bad);
    }
    assertPlainTableName('LongTweet-staging-Table123');
  });

  it('runs the migrate and rollback CLIs against the new stack on AWS (DynamoDB and S3 fakes)', async () => {
    const snap = await legacyBucketSnapshot();
    const tmp = await tempDir('run');
    const dynamo = fakeDynamo();
    const s3 = fakeS3('longtweet-staging-sitebucket-abc123');
    outputs('LongTweet-staging-Table123', 'longtweet-staging-sitebucket-abc123');
    const cli = {
      ...deps,
      ...(await testLedgerDeps()),
      aws: { dynamo: () => dynamo.client, s3: () => s3.client },
      log: () => undefined,
      lockSettleMs: 0,
    };
    const target = ['--snapshot', snap, '--target', 'stage:staging', ...backupFlags];

    assert.equal(await migrateCli([...target, '--dry-run'], cli), 0);
    assert.equal(dynamo.items.size + s3.objects.size, 0, 'the dry run wrote nothing');

    // Another run holds the lock: this one is refused before it writes anything.
    const held = await MigrationLock.acquire(
      awsStore(
        'LongTweet-staging-Table123',
        'longtweet-staging-sitebucket-abc123',
        'us-east-1',
        cli.aws,
      ),
      {
        runId: 'run-other',
        owner: 'migration',
        settleMs: 0,
      },
    );
    const refused = await quietly(() =>
      migrateCli([...target, '--report-dir', path.join(tmp, 'refused')], cli),
    );
    assert.equal(refused.code, 2);
    assert.match(refused.errors, /lock is held by migration \(run-other, token 1\)/);
    assert.equal(s3.objects.size, 0);
    assert.equal(await migrateCli([...target, '--dry-run'], cli), 0, 'a dry run needs no lock');
    await held.release();
    // Only the token counter stays: the next lock takes the next token.
    const counter = (item: string) => item.replace('\u0000', '/') === MIGRATION_LOCK_TOKEN_KEY;
    const items = () => [...dynamo.items.keys()].filter((k) => !counter(k)).length;
    assert.equal(items(), 0, 'the lock is gone again');

    const run1 = path.join(await tempDir('run'), 'r');
    assert.equal(await maintenanceCli(['on', '--target', 'stage:staging'], cli), 0);
    assert.equal(await migrateCli([...target, '--report-dir', run1], cli), 0);
    const page = s3.objects.get('posts/qpJncGe8b');
    assert.ok(page?.metadata[WRITE_ID_METADATA]?.startsWith('run-'), 'pages carry their write id');
    assert.ok(dynamo.items.size > 0);
    const before = { items: dynamo.items.size, objects: s3.objects.size };

    const run2 = path.join(await tempDir('run'), 'r');
    assert.equal(await migrateCli([...target, '--report-dir', run2], cli), 0);
    assert.deepEqual({ items: dynamo.items.size, objects: s3.objects.size }, before);

    assert.equal(await rollbackCli(['--manifest', path.join(run2, 'run-manifest.json')], cli), 0);
    assert.deepEqual(
      { items: dynamo.items.size, objects: s3.objects.size },
      before,
      'run 2 wrote nothing to undo',
    );
    assert.equal(
      await rollbackCli(['--manifest', path.join(run1, 'run-manifest.json'), '--dry-run'], cli),
      0,
    );
    assert.deepEqual({ items: dynamo.items.size, objects: s3.objects.size }, before);
    assert.equal(await rollbackCli(['--manifest', path.join(run1, 'run-manifest.json')], cli), 0);
    assert.equal(items(), 1, 'only the maintenance flag remains after rollback');
    assert.ok(
      s3.objects.size > 0 && [...s3.objects.keys()].every((k) => k.startsWith('legacy/')),
      'except the legacy site files, which are append-only',
    );
  }, 60_000);

  it('exits before the first write when the bucket does not have versioning enabled', async () => {
    const snap = await legacyBucketSnapshot();
    const dynamo = fakeDynamo();
    const s3 = fakeS3('longtweet-staging-sitebucket-abc123', { versioned: false });
    outputs('LongTweet-staging-Table123', 'longtweet-staging-sitebucket-abc123');
    const cli = {
      ...deps,
      ...(await testLedgerDeps()),
      aws: { dynamo: () => dynamo.client, s3: () => s3.client },
      log: () => undefined,
      lockSettleMs: 0,
    };
    const dir = path.join(await tempDir('run'), 'r');
    const run = await quietly(() =>
      migrateCli(
        ['--snapshot', snap, '--target', 'stage:staging', ...backupFlags, '--report-dir', dir],
        cli,
      ),
    );
    assert.equal(run.code, 2);
    assert.match(run.errors, /does not have versioning enabled/);
    assert.match(run.errors, /Nothing was written/);
    assert.equal(dynamo.items.size, 0, 'no record, not even the lock');
    assert.equal(s3.objects.size, 0, 'no object');
    // A dry run reports the same problem.
    const dry = await quietly(() =>
      migrateCli(['--snapshot', snap, '--target', 'stage:staging', '--dry-run'], cli),
    );
    assert.equal(dry.code, 2);
  }, 60_000);

  it('exits before the first write when a missing key reads as 403 (no s3:ListBucket)', async () => {
    const snap = await legacyBucketSnapshot();
    const dynamo = fakeDynamo();
    const s3 = fakeS3('longtweet-staging-sitebucket-abc123', { listBucket: false });
    outputs('LongTweet-staging-Table123', 'longtweet-staging-sitebucket-abc123');
    const cli = {
      ...deps,
      ...(await testLedgerDeps()),
      aws: { dynamo: () => dynamo.client, s3: () => s3.client },
      log: () => undefined,
      lockSettleMs: 0,
    };
    const dir = path.join(await tempDir('run'), 'r');
    const run = await quietly(() =>
      migrateCli(
        ['--snapshot', snap, '--target', 'stage:staging', ...backupFlags, '--report-dir', dir],
        cli,
      ),
    );
    assert.equal(run.code, 2);
    assert.match(run.errors, /s3:ListBucket/);
    assert.equal(dynamo.items.size + s3.objects.size, 0, 'nothing was written');
  }, 60_000);

  it('rollback exits non-zero and keeps the page when the version it replaced has expired', async () => {
    const snap = await legacyBucketSnapshot();
    const tmp = await tempDir('run');
    const bucket = 'longtweet-staging-sitebucket-abc123';
    const dynamo = fakeDynamo();
    const s3 = fakeS3(bucket);
    outputs('LongTweet-staging-Table123', bucket);
    const cli = {
      ...deps,
      ...(await testLedgerDeps()),
      aws: { dynamo: () => dynamo.client, s3: () => s3.client },
      log: () => undefined,
      lockSettleMs: 0,
    };
    const target = ['--snapshot', snap, '--target', 'stage:staging', ...backupFlags];
    assert.equal(await maintenanceCli(['on', '--target', 'stage:staging'], cli), 0);
    assert.equal(await migrateCli([...target, '--report-dir', path.join(tmp, 'one')], cli), 0);
    // Someone replaces a page; a repair run puts the rebuilt one back.
    const store = awsStore('LongTweet-staging-Table123', bucket, 'us-east-1', cli.aws);
    const stale = must(await store.blobGet('posts/bNoTitle7'));
    assert.ok(
      await store.blobReplace('posts/bNoTitle7', stale.etag, new TextEncoder().encode('older'), {}),
    );
    const source = new LocalSnapshot(snap);
    const manifest = await source.readManifest();
    const old = must(manifest.keys.find((entry) => entry.key === 'bNoTitle7'));
    await rm(path.join(snap, old.file));
    manifest.keys = manifest.keys.filter((entry) => entry.key !== 'bNoTitle7');
    manifest.objectCount = manifest.keys.length;
    await publishSnapshot(source, manifest);
    await addObjects(snap, [
      {
        key: 'bNoTitle7',
        bytes: Buffer.from(
          legacyPostHtml({
            id: 'bNoTitle7',
            user: '135792468',
            handle: 'fixture_writer',
            title: 'A revised synthetic post',
            text: 'This is a made-up revision.',
            createdDate: '2020-07-20T00:00:00.000Z',
          }),
        ),
      },
    ]);
    assert.equal(await migrateCli([...target, '--report-dir', path.join(tmp, 'two')], cli), 0);
    const ours = must(await store.blobGet('posts/bNoTitle7'));
    // Thirty days later the older versions have expired.
    for (const v of await store.blobVersions('posts/bNoTitle7')) {
      if (v.versionId !== ours.versionId)
        await store.blobDeleteVersion('posts/bNoTitle7', v.versionId);
    }
    const lines: string[] = [];
    const code = await rollbackCli(['--manifest', path.join(tmp, 'two', 'run-manifest.json')], {
      ...cli,
      log: (l) => void lines.push(l),
    });
    assert.equal(code, 3);
    const log = lines.join('\n');
    // The whole post is refused, its record included.
    assert.match(
      log,
      /refused blob posts\/bNoTitle7: post bNoTitle7 refused as a whole: posts\/bNoTitle7: the version this run replaced \(.+\) no longer exists/,
    );
    assert.match(log, /refused kv posts\/bNoTitle7: post bNoTitle7 refused as a whole/);
    assert.equal(must(await store.blobGet('posts/bNoTitle7')).versionId, ours.versionId);
  }, 60_000);
});

/** Runs a CLI call with console.error captured. */
async function quietly(run: () => Promise<number>): Promise<{ code: number; errors: string }> {
  const errors: string[] = [];
  const real = console.error;
  console.error = (line: unknown) => void errors.push(String(line));
  try {
    return { code: await run(), errors: errors.join('\n') };
  } finally {
    console.error = real;
  }
}

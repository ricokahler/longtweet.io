import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import path from 'node:path';
import { verifyBackups, type ApplyWindow } from '../load/backups';
import { LedgerUnavailable, LockLost, RUN_FORMAT, StopRun } from '../load/journal';
import { openLedger, type BackupProof, type LedgerRun, type MigrationLedger } from '../load/ledger';
import { LockHeldError, MigrationLock, settleMsFor } from '../load/lock';
import { PreflightError } from '../load/store';
import {
  describeTarget,
  openTarget,
  resolveTarget,
  type TargetDeps,
  type TargetSpec,
} from '../load/target';
import { newSnapshotId } from '../snapshot/layout';
import { DEFAULT_SITE, formatReport, runMigration } from '../run';
import { canonicalJson } from '../util/common';
import { requireMaintenance } from './maintenance';
import { args, fail, int, isMain, openSnapshot, runCli, userPath } from './shared';

const USAGE = `Usage: npm run migrate -- --snapshot <folder | s3://bucket/snapshots/<id>/> --target <target> [options]

  --snapshot <path>       Snapshot export folder or S3 location
  --snapshot-region <r>   Snapshot S3 region
  --target <target>       folder:<dir>, stage:<stage>, or config:<file>
  --region <region>       Target stack region (default us-east-1)
  --dry-run               Plan the import and record only the run in Postgres
  --dynamodb-backup <arn> Required for apply. Available on-demand target table backup
  --aurora-snapshot <id>  Required for apply. Available manual target cluster snapshot
  --resume <run-id>       Resume an interrupted apply against the same target and snapshot
  --operator <name>       Operator recorded in the ledger (default OS username)
  --report-dir <dir>      Optional new directory for a local copy of the report and ledger entries
  --site-url <url>        Public origin used in rebuilt pages (default ${DEFAULT_SITE.siteUrl})
  --site-name <name>      Site name used in rebuilt pages (default ${DEFAULT_SITE.siteName})
  --batch-size <n>        Posts rebuilt and written at a time (default 50)
  --concurrency <n>       Parallel dry-run checks (default 8)`;

async function isEmptyOrMissing(dir: string): Promise<boolean> {
  try {
    return (await readdir(dir)).length === 0;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return true;
    throw err;
  }
}

export interface CliDeps extends TargetDeps {
  log?: (line: string) => void;
  lockSettleMs?: number;
  ledger?: (spec?: TargetSpec) => MigrationLedger;
  verifyBackups?: (spec: TargetSpec, proof: BackupProof, window: ApplyWindow) => Promise<void>;
}

async function main(argv: string[], deps: CliDeps): Promise<number> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const a = args(
    {
      snapshot: { type: 'string' },
      'snapshot-region': { type: 'string' },
      target: { type: 'string' },
      region: { type: 'string' },
      'dry-run': { type: 'boolean' },
      'report-dir': { type: 'string' },
      'dynamodb-backup': { type: 'string' },
      'aurora-snapshot': { type: 'string' },
      resume: { type: 'string' },
      operator: { type: 'string' },
      'site-url': { type: 'string' },
      'site-name': { type: 'string' },
      'batch-size': { type: 'string' },
      concurrency: { type: 'string' },
    },
    USAGE,
    argv,
  );
  if (!a.snapshot || !a.target) fail(`--snapshot and --target are required\n\n${USAGE}`, 64);
  const dryRun = Boolean(a['dry-run']);
  if (dryRun && (a['report-dir'] !== undefined || a.resume !== undefined))
    fail('A dry run takes neither --report-dir nor --resume', 64);
  const backupArn = a['dynamodb-backup']?.trim();
  const snapshotId = a['aurora-snapshot']?.trim();
  if (!dryRun && !a.resume && (!backupArn || !snapshotId))
    fail('Apply requires --dynamodb-backup and --aurora-snapshot', 64);
  const batchSize = int(a['batch-size'], 50, 'batch-size');
  const concurrency = int(a.concurrency, 8, 'concurrency');
  const reportDir = a['report-dir'] ? userPath(a['report-dir']) : null;
  if (reportDir && !(await isEmptyOrMissing(reportDir)))
    fail(`${reportDir} is not empty; choose a new local report directory`, 64);

  const spec = await resolveTarget(a.target, { ...deps, region: a.region, resolvePath: userPath });
  const db = (deps.ledger ?? openLedger)(spec);
  await db.ping();
  const reader = openSnapshot(a.snapshot, a['snapshot-region']);
  const { manifest, hash } = await reader.readVerifiedManifest();
  const previous = a.resume ? await db.run(a.resume) : null;
  const startedAt = previous?.startedAt ?? (await db.databaseNow());
  const runId = a.resume ?? `run-${newSnapshotId(new Date(startedAt).toISOString())}`;
  const site = {
    siteUrl: a['site-url'] ?? previous?.site.siteUrl ?? DEFAULT_SITE.siteUrl,
    siteName: a['site-name'] ?? previous?.site.siteName ?? DEFAULT_SITE.siteName,
  };
  const target = describeTarget(spec);
  if (
    a.resume &&
    (previous?.mode !== 'apply' ||
      previous.status === 'completed' ||
      previous.snapshotHash !== hash ||
      previous.snapshotLocation !== reader.location ||
      previous.target !== target ||
      canonicalJson(site) !== canonicalJson(previous.site))
  )
    fail('Resume requires an unfinished apply run with the same export, target and site', 2);

  const backups =
    previous?.backups ??
    (backupArn && snapshotId ? { dynamodb: backupArn, aurora: snapshotId } : undefined);
  const run: LedgerRun = {
    id: runId,
    mode: dryRun ? 'dry-run' : 'apply',
    snapshotHash: hash,
    snapshotLocation: reader.location,
    target,
    targetSpec: spec,
    site,
    operator: a.operator?.trim() || userInfo().username,
    startedAt,
    ...(!dryRun && backups ? { backups } : {}),
  };
  if (!dryRun) {
    if (!backups?.dynamodb || !backups.aurora) fail('Apply requires both recorded backups', 2);
    await (deps.verifyBackups ?? verifyBackups)(spec, backups, {
      exportedAt: manifest.completedAt,
      startedAt,
    });
  }

  const opened = await openTarget(spec, { ...deps, owner: runId, readOnly: dryRun, log });
  let lock: MigrationLock | null = null;
  let started = false;
  try {
    await opened.store.preflight();
    if (!dryRun) {
      await db.ping();
      lock = await MigrationLock.acquire(opened.store, {
        runId,
        owner: 'migration',
        settleMs: deps.lockSettleMs ?? settleMsFor(spec.kind),
        log,
      });
      await requireMaintenance(opened.store);
      await lock.verify();
      await db.claimTarget(opened.description, lock.token);
      await db.requireSettledPuts(a.resume);
    }
    const fence = lock?.token ?? 0;
    if (a.resume) {
      const current = await db.run(runId);
      if (current?.status === 'completed') fail('This run has already completed', 2);
      if (await db.hasRollback(runId))
        fail('This apply run has a rollback. Start a new apply run.', 2);
      await lock?.verify();
      await db.resumeApply(runId, fence);
    } else {
      await db.start(run, fence);
    }
    started = true;
    log(`Migration ledger run ${runId}`);
    const result = await runMigration({
      reader,
      target: opened.store,
      targetDescription: opened.description,
      site,
      journal: dryRun ? null : await db.journal(runId, fence),
      ledger: { db, runId, snapshotHash: hash, fence, resume: Boolean(a.resume) },
      ...(lock ? { lock } : {}),
      batchSize,
      concurrency,
      log,
    });
    const { report } = result;
    let ok = report.ok;
    let counts = {
      expected: report.posts.in,
      imported: report.posts.written,
      skipped: report.posts.skipped,
      failed: report.posts.failed + report.posts.deleted.length,
      uncertain: 0,
    };
    let comparison = {};
    if (!dryRun) {
      lock?.assertHeld();
      counts = await db.counts(runId);
      const { expected, imported, skipped, uncertain } = counts;
      const dynamodb = result.targetPostCount;
      const s3 = await opened.store.postPageCount();
      lock?.assertHeld();
      const mismatch =
        expected !== report.posts.in ||
        imported + skipped !== expected ||
        dynamodb !== expected ||
        s3 !== expected;
      const detail = `source ${report.posts.in}, ledger successes + skips ${imported + skipped}, DynamoDB ${dynamodb}, S3 ${s3}`;
      report.checks.push({
        name: 'source, ledger and destination post counts match',
        ok: !mismatch,
        detail,
      });
      comparison = { mismatch, dynamodb, s3 };
      ok &&= !mismatch && uncertain === 0;
    }
    if (ok) {
      await lock?.verify();
      await db.requireSettledPuts();
    }
    if (
      !(await db.finish(
        runId,
        { ...counts, ...comparison, status: ok ? 'completed' : 'failed' },
        fence,
      ))
    )
      throw new LockLost('The apply run was superseded');
    started = false;
    report.ok = ok;
    log(formatReport(report));
    if (reportDir) {
      await mkdir(reportDir, { recursive: true });
      const header = {
        type: 'header',
        format: RUN_FORMAT,
        runId,
        startedAt: (await db.run(runId))?.startedAt,
        snapshot: { location: reader.location },
        target: opened.description,
        targetSpec: spec,
      };
      await writeFile(
        path.join(reportDir, 'run-manifest.json'),
        `${JSON.stringify(
          {
            header,
            finishedAt: report.finishedAt,
            entries: await db.entries(runId),
          },
          null,
          2,
        )}\n`,
      );
      await writeFile(path.join(reportDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
      log(`Saved local report in ${reportDir}`);
    }
    if (!dryRun)
      log(`Roll back with npm run migrate:rollback -- --target ${a.target} --run ${runId}`);
    return ok ? 0 : 1;
  } catch (err) {
    if (started && !(err instanceof LedgerUnavailable)) {
      try {
        const counts = dryRun
          ? { expected: 0, imported: 0, skipped: 0, failed: 0, uncertain: 0 }
          : await db.counts(runId);
        await db.finish(runId, { ...counts, status: 'interrupted' }, lock?.token);
      } catch {
        // An outage leaves the durable run open for resume.
      }
    }
    if (err instanceof LedgerUnavailable)
      fail(`${err.message} Run ${runId} stopped. No further target writes were started.`, 2);
    if (err instanceof LockHeldError || err instanceof StopRun)
      fail(`${err.message} (${runId})`, 2);
    throw err;
  } finally {
    await lock?.release().catch(() => undefined);
    await opened.store.close();
  }
}

export function migrateCli(argv: string[], deps: CliDeps = {}): Promise<number> {
  return runCli(async () => {
    try {
      return await main(argv, deps);
    } catch (err) {
      if (err instanceof PreflightError) fail(`${err.message}. Nothing was written.`, 2);
      if (err instanceof LedgerUnavailable) fail(err.message, 2);
      throw err;
    }
  });
}

if (isMain(import.meta.url)) {
  void migrateCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}

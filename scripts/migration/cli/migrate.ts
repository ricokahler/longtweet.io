// npm run migrate -- --snapshot <dir | s3://...> --target <folder:<dir> | stage:<stage> | config:<file>> [--dry-run]
//
// Rebuilds every legacy post from a snapshot into the new stack. Reads only
// the snapshot; never touches the legacy bucket or tables. A dry run reads
// the snapshot and the target and prints the plan; it writes nothing at all,
// not even a local report.

import { readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { readJournal, RunJournal, StopRun } from '../load/journal';
import { LockHeldError, MigrationLock, settleMsFor } from '../load/lock';
import { PreflightError } from '../load/store';
import { openTarget, resolveTarget, type TargetDeps } from '../load/target';
import { newSnapshotId } from '../snapshot/layout';
import { DEFAULT_SITE, formatReport, runMigration } from '../run';
import { args, fail, int, isMain, openSnapshot, runCli, userPath } from './shared';

const USAGE = `Usage: npm run migrate -- --snapshot <folder | s3://bucket/snapshots/<id>/> --target <target> [options]

  --snapshot <path>      Snapshot folder, or its S3 location
  --snapshot-region <r>  Region when the snapshot is in S3 (default us-east-1)
  --target <target>      folder:<dir>     a local copy of the new stack
                         stage:<stage>    the new stack's table and bucket, from the
                                          outputs of the LongTweet-<stage> stack
                         config:<file>    {"table", "bucket", "region"} given explicitly
  --region <region>      Region of the target stack (default us-east-1)
  --dry-run              Print the plan and the checks; write nothing anywhere
  --report-dir <dir>     Where to save the journal, run manifest and report
                         (default data/migration/runs/<run id>; must be new or empty)
  --site-url <url>       Public origin used in rebuilt pages (default ${DEFAULT_SITE.siteUrl})
  --site-name <name>     Site name used in rebuilt pages (default ${DEFAULT_SITE.siteName})
  --batch-size <n>       Posts rebuilt and written at a time (default 50)
  --concurrency <n>      Parallel writes (default 8)`;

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
  /** Wait after taking the migration lock; tests pass 0. */
  lockSettleMs?: number;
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
  if (dryRun && a['report-dir'] !== undefined) {
    fail('a dry run writes nothing, so it takes no --report-dir; it prints to the terminal', 64);
  }
  const batchSize = int(a['batch-size'], 50, 'batch-size');
  const concurrency = int(a.concurrency, 8, 'concurrency');

  const spec = await resolveTarget(a.target, { ...deps, region: a.region, resolvePath: userPath });
  const startedAt = new Date().toISOString();
  const runId = `run-${newSnapshotId(startedAt)}`;
  const reader = openSnapshot(a.snapshot, a['snapshot-region']);
  const reportDir = dryRun
    ? null
    : userPath(a['report-dir'] ?? path.join('data', 'migration', 'runs', runId));
  if (reportDir && !(await isEmptyOrMissing(reportDir))) {
    fail(`${reportDir} is not empty; each run needs a new report folder`, 64);
  }

  const opened = await openTarget(spec, { ...deps, owner: runId, readOnly: dryRun, log }).catch(
    (err: unknown) => {
      if (err instanceof PreflightError) fail(`${err.message}. Nothing was written.`, 2);
      throw err;
    },
  );
  let journal: RunJournal | null = null;
  let lock: MigrationLock | null = null;
  try {
    // Before anything is written: the target must be fit to migrate into
    // (bucket versioning on, the permissions the run and a rollback need).
    try {
      await opened.store.preflight();
    } catch (err) {
      if (err instanceof PreflightError) fail(`${err.message}. Nothing was written.`, 2);
      throw err;
    }
    if (!dryRun) {
      // The app's write routes stand down while this lock is held.
      try {
        lock = await MigrationLock.acquire(opened.store, {
          runId,
          owner: 'migration',
          settleMs: deps.lockSettleMs ?? settleMsFor(spec.kind),
          log,
        });
      } catch (err) {
        if (err instanceof LockHeldError) fail(err.message, 2);
        throw err;
      }
    }
    if (reportDir) {
      journal = await RunJournal.create(reportDir, {
        runId,
        startedAt,
        snapshot: { location: reader.location },
        target: opened.description,
        targetSpec: spec,
      });
    }
    let result;
    try {
      result = await runMigration({
        reader,
        target: opened.store,
        targetDescription: opened.description,
        journal,
        ...(lock ? { lock } : {}),
        site: {
          siteUrl: a['site-url'] ?? DEFAULT_SITE.siteUrl,
          siteName: a['site-name'] ?? DEFAULT_SITE.siteName,
        },
        batchSize,
        concurrency,
        log,
      });
    } catch (err) {
      if (err instanceof StopRun) {
        fail(
          `${err.message}. Writing stopped. Roll back with the journal in ${reportDir ?? ''}`,
          2,
        );
      }
      throw err;
    }

    log('');
    log(formatReport(result.report));
    if (journal && reportDir) {
      await journal.close();
      journal = null;
      const { header, entries } = await readJournal(path.join(reportDir, 'written.jsonl'));
      const manifest = { header, finishedAt: result.report.finishedAt, entries };
      await writeFile(
        path.join(reportDir, 'run-manifest.json'),
        `${JSON.stringify(manifest, null, 2)}\n`,
      );
      await writeFile(
        path.join(reportDir, 'report.json'),
        `${JSON.stringify(result.report, null, 2)}\n`,
      );
      log(`\nSaved the journal, run manifest and report in ${reportDir}`);
      log(
        `Roll back with: npm run migrate:rollback -- --manifest ${path.join(reportDir, 'run-manifest.json')}`,
      );
    }
    return result.report.ok ? 0 : 1;
  } finally {
    // Whatever happened: close the journal, release the migration lock and
    // the folder lock.
    await journal?.close().catch(() => undefined);
    await lock?.release().catch(() => undefined);
    await opened.store.close();
  }
}

/** The command, for scripts and tests: returns its exit code. */
export function migrateCli(argv: string[], deps: CliDeps = {}): Promise<number> {
  return runCli(() => main(argv, deps));
}

if (isMain(import.meta.url)) {
  void migrateCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}

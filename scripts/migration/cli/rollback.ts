// npm run migrate:rollback -- --manifest <run-manifest.json | written.jsonl> [--dry-run]
//
// Puts every key one migration run changed back to what it held before the
// run (deleting keys the run created): blobs by deleting exactly the version
// the run wrote, records only while they still carry the run's write id. It
// runs under the migration lock. The target comes from the run manifest and
// is checked the same way as for a run, so the legacy stack can never be
// touched.

import { readRunManifest } from '../load/run-manifest';
import { rollback } from '../load/rollback';
import { LockHeldError, MigrationLock, settleMsFor } from '../load/lock';
import { StopRun } from '../load/journal';
import { PreflightError } from '../load/store';
import { openTarget, type TargetDeps } from '../load/target';
import { args, fail, isMain, runCli, userPath } from './shared';

const USAGE = `Usage: npm run migrate:rollback -- --manifest <file> [--dry-run] [--include-changed]

  --manifest <file>    run-manifest.json of the run to undo (or written.jsonl if the run crashed)
  --dry-run            List what would be restored or deleted; change nothing
  --include-changed    Also undo keys whose content changed after the run`;

type Deps = TargetDeps & { log?: (line: string) => void; lockSettleMs?: number };

async function main(argv: string[], deps: Deps): Promise<number> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const a = args(
    {
      manifest: { type: 'string' },
      'dry-run': { type: 'boolean' },
      'include-changed': { type: 'boolean' },
    },
    USAGE,
    argv,
  );
  if (!a.manifest) fail(`--manifest is required\n\n${USAGE}`, 64);
  const manifest = await readRunManifest(userPath(a.manifest));
  const dryRun = Boolean(a['dry-run']);
  const opened = await openTarget(manifest.header.targetSpec, {
    ...deps,
    owner: `rollback ${manifest.header.runId}`,
    readOnly: dryRun,
    log,
  }).catch((err: unknown) => {
    if (err instanceof PreflightError) fail(`${err.message}. Nothing was changed.`, 2);
    throw err;
  });
  let lock: MigrationLock | null = null;
  try {
    try {
      await opened.store.preflight();
    } catch (err) {
      if (err instanceof PreflightError) fail(`${err.message}. Nothing was changed.`, 2);
      throw err;
    }
    if (!dryRun) {
      // The app's write routes stand down while a rollback changes posts too.
      try {
        lock = await MigrationLock.acquire(opened.store, {
          runId: manifest.header.runId,
          owner: 'rollback',
          settleMs: deps.lockSettleMs ?? settleMsFor(manifest.header.targetSpec.kind),
          log,
        });
      } catch (err) {
        if (err instanceof LockHeldError) fail(err.message, 2);
        throw err;
      }
    }
    log(
      `Rolling back ${manifest.header.runId}: ${manifest.entries.length} journaled writes on ${opened.description}`,
    );
    let r;
    try {
      r = await rollback(manifest, {
        target: opened.store,
        dryRun,
        includeChanged: Boolean(a['include-changed']),
        ...(lock ? { lock } : {}),
      });
    } catch (err) {
      // The lock was lost: nothing more was written. Run the rollback again.
      if (err instanceof StopRun)
        fail(`${err.message}. Rollback stopped part way; run it again.`, 2);
      throw err;
    }
    const verb = dryRun ? 'Would' : 'Did';
    log(
      `${verb} restore ${r.restored.length} and delete ${r.deleted.length} keys; already gone ${r.alreadyGone.length}; written by someone else since (kept) ${r.notThisRun.length}; edited since the run (kept) ${r.changedSinceRun.length}; changed during rollback (kept) ${r.conflicts.length}; refused ${r.refused.length}; users kept for posts still on the stack ${r.stillUsed.length}; legacy site files kept (append-only) ${r.appendOnly.length}`,
    );
    for (const k of [...r.changedSinceRun, ...r.conflicts]) log(`  kept ${k.store} ${k.key}`);
    for (const k of r.refused) log(`  refused ${k.store} ${k.key}: ${k.reason}`);
    return r.changedSinceRun.length + r.conflicts.length + r.refused.length > 0 ? 3 : 0;
  } finally {
    await lock?.release().catch(() => undefined);
    await opened.store.close();
  }
}

/** The command, for scripts and tests: returns its exit code. */
export function rollbackCli(argv: string[], deps: Deps = {}): Promise<number> {
  return runCli(() => main(argv, deps));
}

if (isMain(import.meta.url)) {
  void rollbackCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}

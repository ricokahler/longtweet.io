import { userInfo } from 'node:os';
import { LedgerUnavailable, RUN_FORMAT, StopRun } from '../load/journal';
import { isUncertain, openLedger, unitKey } from '../load/ledger';
import { LockHeldError, MigrationLock, settleMsFor } from '../load/lock';
import { rollback } from '../load/rollback';
import { readRunManifest } from '../load/run-manifest';
import { PreflightError } from '../load/store';
import { checkTarget, describeTarget, openTarget, resolveTarget } from '../load/target';
import { newSnapshotId } from '../snapshot/layout';
import type { CliDeps } from './migrate';
import { requireMaintenance } from './maintenance';
import { args, fail, isMain, runCli, userPath } from './shared';

const USAGE = `Usage: npm run migrate:rollback -- --run <apply-run-id> [--target <target>] [options]

  --target <target>    Stage or target config used for apply
  --manifest <file>    Optional local report used to find the original run ID and stage
  --region <region>    Target stack region (default us-east-1)
  --operator <name>    Operator recorded in the ledger (default OS username)
  --resume <run-id>   Resume an interrupted rollback
  --dry-run           Plan the rollback without changing the target`;

async function main(argv: string[], deps: CliDeps): Promise<number> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const a = args(
    {
      run: { type: 'string' },
      target: { type: 'string' },
      manifest: { type: 'string' },
      region: { type: 'string' },
      operator: { type: 'string' },
      resume: { type: 'string' },
      'dry-run': { type: 'boolean' },
    },
    USAGE,
    argv,
  );
  if (a.run === undefined && a.manifest === undefined) fail(USAGE, 64);
  const dryRun = Boolean(a['dry-run']);
  if (dryRun && a.resume) fail('A rollback dry run takes no --resume', 64);
  const mirror = a.manifest ? (await readRunManifest(userPath(a.manifest))).header : undefined;
  const id = a.run ?? mirror?.runId;
  if (!id) fail('An apply run ID is required', 64);
  const spec = a.target
    ? await resolveTarget(a.target, { ...deps, region: a.region, resolvePath: userPath })
    : mirror?.targetSpec;
  if (!spec) fail('A target or manifest is required to locate the migration ledger', 64);
  if (!a.target) await checkTarget(spec, deps);
  const db = (deps.ledger ?? openLedger)(spec);
  await db.ping();
  const original = await db.run(id);
  if (original?.mode !== 'apply' || describeTarget(spec) !== original.target)
    fail('The migration ledger has no matching apply run', 2);

  const runId = a.resume ?? `run-${newSnapshotId(new Date().toISOString())}`;
  const targetSpec = a.target && spec ? spec : original.targetSpec;
  const opened = await openTarget(targetSpec, {
    ...deps,
    owner: runId,
    readOnly: dryRun,
    log,
  });
  let lock: MigrationLock | null = null;
  let started = false;
  try {
    await opened.store.preflight();
    await db.ping();
    if (!dryRun) {
      lock = await MigrationLock.acquire(opened.store, {
        runId,
        owner: 'rollback',
        settleMs: deps.lockSettleMs ?? settleMsFor(original.targetSpec.kind),
        log,
      });
      await requireMaintenance(opened.store);
      await lock.verify();
      await db.claimTarget(opened.description, lock.token);
    }
    await db.requireSettledPuts();
    if (a.resume) {
      const previous = await db.run(runId);
      if (
        previous?.mode !== 'rollback' ||
        previous.rollbackOf !== id ||
        previous.status === 'completed'
      )
        fail('Resume requires an unfinished rollback of the selected apply run', 2);
      await db.resume(runId);
    } else {
      await db.start({
        id: runId,
        mode: dryRun ? 'dry-run' : 'rollback',
        snapshotHash: original.snapshotHash,
        snapshotLocation: original.snapshotLocation,
        target: original.target,
        targetSpec: original.targetSpec,
        site: original.site,
        operator: a.operator?.trim() || userInfo().username,
        rollbackOf: id,
      });
    }
    started = true;
    log(`Migration ledger run ${runId}`);
    const entries = await db.entries(id);
    const uncertain = new Map(
      entries.filter(isUncertain).map((e) => [unitKey(e.unitKind, e.unit), e]),
    );
    const certain = entries.filter(
      (e) => e.status === 'done' && !uncertain.has(unitKey(e.unitKind, e.unit)),
    );
    for (const e of uncertain.values()) log(`  manual review required for ${e.unitKind} ${e.unit}`);
    if (!dryRun) {
      await db.prepareRollback(runId, id);
      for (const e of uncertain.values())
        if (e.unitKind === 'post') await db.recordRollback(runId, id, e.unit, 'uncertain');
    }
    const summary = {
      expected: new Set(entries.filter((e) => e.unitKind === 'post').map((e) => e.unit)).size,
      imported: 0,
      skipped: 0,
      failed: 0,
      uncertain: [...uncertain.values()].filter((e) => e.unitKind === 'post').length,
    };
    const r = await rollback(
      {
        header: {
          type: 'header',
          format: RUN_FORMAT,
          runId: id,
          startedAt: original.startedAt,
          snapshot: { location: original.snapshotLocation },
          target: original.target,
          targetSpec: original.targetSpec,
        },
        entries: certain,
        dir: '',
        finishedAt: null,
      },
      {
        target: opened.store,
        dryRun,
        ...(lock ? { lock, beforeWrite: () => db.ping() } : {}),
        readBackup: (name) => db.readBackup(id, name),
        confirmPutAttempts: (seq, attempts) => db.confirmExpiredPuts(id, seq, attempts),
        afterPost: async (post, status) => {
          if (dryRun) {
            if (status === 'restored') summary.imported++;
            else summary[status]++;
          } else {
            await db.recordRollback(runId, id, post, status);
          }
        },
      },
    );
    const ok =
      r.changedSinceRun.length + r.conflicts.length + r.refused.length + uncertain.size === 0;
    const counts = dryRun ? summary : await db.counts(runId);
    await lock?.verify();
    if (!(await db.finish(runId, { ...counts, status: ok ? 'completed' : 'failed' }))) {
      await db.requireSettledPuts();
      throw new StopRun('The rollback could not be completed');
    }
    started = false;
    const verb = dryRun ? 'Would' : 'Did';
    log(
      `${verb} restore ${r.restored.length} and delete ${r.deleted.length} keys; already gone ${r.alreadyGone.length}; written by someone else since (kept) ${r.notThisRun.length}; edited since the run (kept) ${r.changedSinceRun.length}; changed during rollback (kept) ${r.conflicts.length}; refused ${r.refused.length}; users kept for remaining posts ${r.stillUsed.length}; legacy site files kept ${r.appendOnly.length}`,
    );
    for (const k of [...r.changedSinceRun, ...r.conflicts]) log(`  kept ${k.store} ${k.key}`);
    for (const k of r.refused) log(`  refused ${k.store} ${k.key}: ${k.reason}`);
    return ok ? 0 : 3;
  } catch (err) {
    if (started && !dryRun && !(err instanceof LedgerUnavailable)) {
      try {
        await db.finish(runId, { ...(await db.counts(runId)), status: 'interrupted' });
      } catch {
        // The run stays open for resume if the ledger is unreachable.
      }
    }
    if (err instanceof StopRun)
      fail(`${err.message} Rollback ${runId} stopped. Resume it with --resume ${runId}.`, 2);
    throw err;
  } finally {
    await lock?.release().catch(() => undefined);
    await opened.store.close();
  }
}

export function rollbackCli(argv: string[], deps: CliDeps = {}): Promise<number> {
  return runCli(async () => {
    try {
      return await main(argv, deps);
    } catch (err) {
      if (
        err instanceof LedgerUnavailable ||
        err instanceof PreflightError ||
        err instanceof LockHeldError
      )
        fail(err.message, 2);
      throw err;
    }
  });
}

if (isMain(import.meta.url)) {
  void rollbackCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}

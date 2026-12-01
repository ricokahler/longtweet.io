import { MIGRATION_MAINTENANCE_KEY } from '../../../src/server/maintenance';
import { StopRun } from '../load/journal';
import { openLedger } from '../load/ledger';
import { LockHeldError, MigrationLock, settleMsFor } from '../load/lock';
import { reconcilePending } from '../load/resume';
import type { MigrationStore } from '../load/store';
import { openTarget, resolveTarget } from '../load/target';
import { newSnapshotId } from '../snapshot/layout';
import type { CliDeps } from './migrate';
import { args, fail, isMain, runCli, userPath } from './shared';

export async function requireMaintenance(store: MigrationStore) {
  if ((await store.kvGet(MIGRATION_MAINTENANCE_KEY)) === null)
    throw new StopRun('Enable maintenance with migrate:maintenance on before changing the target');
}

const USAGE =
  'Usage: npm run migrate:maintenance -- <on | settle | off> --target <target> [--region <region>]';

export function maintenanceCli(argv: string[], deps: CliDeps = {}): Promise<number> {
  return runCli(async () => {
    const [action, ...options] = argv;
    if (action !== 'on' && action !== 'settle' && action !== 'off') fail(USAGE, 64);
    const a = args({ target: { type: 'string' }, region: { type: 'string' } }, USAGE, options);
    if (!a.target) fail(USAGE, 64);
    const spec = await resolveTarget(a.target, {
      ...deps,
      region: a.region,
      resolvePath: userPath,
    });
    const log = deps.log ?? ((line: string) => console.log(line));
    const runId = `maintenance-${newSnapshotId(new Date().toISOString())}`;
    const { store, description } = await openTarget(spec, { ...deps, owner: runId, log });
    let lock: MigrationLock | undefined;
    try {
      lock = await MigrationLock.acquire(store, {
        runId,
        owner: 'maintenance',
        settleMs: deps.lockSettleMs ?? settleMsFor(spec.kind),
        log,
      });
      await lock.verify();
      const current = await store.kvGet(MIGRATION_MAINTENANCE_KEY);
      if (action === 'on') {
        if (
          current === null &&
          !(await store.kvCreate(
            MIGRATION_MAINTENANCE_KEY,
            { enabled: true },
            { fence: lock.fence },
          ))
        )
          throw new StopRun('The maintenance flag changed while enabling it. Retry the command');
        log('Migration maintenance is on');
        return 0;
      }
      const db = (deps.ledger ?? openLedger)(spec);
      await db.claimTarget(description, lock.token);
      if (action === 'off') {
        await db.requireSettledPuts();
        if (
          current !== null &&
          !(await store.kvDeleteIf(MIGRATION_MAINTENANCE_KEY, current, { fence: lock.fence }))
        )
          throw new StopRun('The maintenance flag changed while lifting it. Retry the command');
        log('Migration maintenance is off');
        return 0;
      }
      await requireMaintenance(store);
      for (let pending = await db.pendingPutRun(); pending; pending = await db.pendingPutRun()) {
        if (pending.target !== description)
          throw new StopRun(`Run ${pending.id} must be settled against its recorded target`);
        await lock.verify();
        await db.adoptPendingRun(pending.id, lock.token);
        const journal = await db.journal(pending.id, lock.token);
        await reconcilePending(await db.entries(pending.id), store, journal, lock, {
          db,
          runId: pending.id,
          fence: lock.token,
        });
        if ((await db.pendingPutRun())?.id === pending.id)
          throw new StopRun(`Run ${pending.id} still has an unresolved S3 PUT. Retry settlement`);
      }
      log('All migration S3 PUTs are settled');
      return 0;
    } catch (err) {
      if (err instanceof StopRun || err instanceof LockHeldError) fail(err.message, 2);
      throw err;
    } finally {
      await lock?.release().catch(() => undefined);
      await store.close();
    }
  });
}

if (isMain(import.meta.url)) process.exitCode = await maintenanceCli(process.argv.slice(2));

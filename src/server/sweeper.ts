import {
  abortPublish,
  sweepDeletions,
  type AccountStores,
  type SweepOptions,
  type SweepResult,
} from './accounts';
import type { Logger } from './logger';
import { MIGRATION_LOCK_KEY } from './maintenance';
import { withdrawStalePublishes, type StalePublishResult } from './posts/store';

// The scheduled job that finishes account deletions (see accounts.ts) and
// withdraws publishes that died midway (see posts/store.ts). It reports
// every run in one log line and makes failures loud:
//   - the invocation fails (SweepFailedError) when any deletion job or any
//     stale-publish cleanup failed, so the function's Errors metric shows it;
//   - the log line {"msg":"sweep", ...} carries the counts, for metric
//     filters such as { $.msg = "sweep" && $.level = "error" };
//   - the same line publishes CloudWatch metrics (embedded metric format) in
//     the namespace LongTweet/<stage>: DeletionJobsFailed, DeletionJobsOpen,
//     DeletionOldestOpenSeconds and StalePublishCleanupsFailed.

export class SweepFailedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SweepFailedError';
  }
}

export const sweepMetricNamespace = (stage: string) => `LongTweet/${stage}`;

/** Stale-publish markers looked at per sweep. */
const STALE_PUBLISH_SCAN = 25;

export interface FullSweepResult extends SweepResult {
  stalePublishes: StalePublishResult;
}

export async function runDeletionSweep(
  stores: AccountStores,
  logger: Logger,
  stage: string,
  now: () => number = Date.now,
  options: SweepOptions = {},
): Promise<FullSweepResult> {
  const started = performance.now();
  const durationMs = () => Math.round(performance.now() - started);
  let result: FullSweepResult;
  try {
    // While a migration of the 2020 posts is writing (see maintenance.ts),
    // both parts of the sweep stand down and leave their work for the next
    // one. The lock is only looked up when there is work, so an idle sweep
    // costs the same as before.
    let migrating: Promise<boolean> | undefined;
    const standDown = () =>
      (migrating ??= stores.kv.get(MIGRATION_LOCK_KEY).then((lock) => lock !== null));
    const deletions = await sweepDeletions(stores, now, { standDown, ...options });
    const stalePublishes = await withdrawStalePublishes(stores, now, {
      limit: STALE_PUBLISH_SCAN,
      onWithdrawn: (authorId, postId) => abortPublish(stores.kv, authorId, postId),
      standDown,
    });
    result = { ...deletions, stalePublishes };
  } catch (error) {
    // The sweep itself could not run (for example the table is unreachable).
    logger.log('error', 'sweep', {
      errorName: error instanceof Error ? error.name : 'unknown',
      durationMs: durationMs(),
    });
    throw error;
  }
  const open = result.pending + result.failed + result.deferred;
  const failures = [...new Set([...result.failures, ...result.stalePublishes.failures])];
  const failed = result.failed > 0 || result.stalePublishes.failed > 0;
  logger.log(
    failed ? 'error' : 'info',
    'sweep',
    {
      finished: result.finished,
      pending: result.pending,
      failed: result.failed,
      deferred: result.deferred,
      oldestOpenSeconds: result.oldestOpenSeconds,
      stalePublishesWithdrawn: result.stalePublishes.withdrawn,
      stalePublishesFailed: result.stalePublishes.failed,
      ...(result.stoodDown || result.stalePublishes.stoodDown ? { skipped: 'migration' } : {}),
      ...(failures.length > 0 ? { failures: failures.join(',') } : {}),
      durationMs: durationMs(),
    },
    {
      namespace: sweepMetricNamespace(stage),
      values: {
        DeletionJobsFailed: { value: result.failed, unit: 'Count' },
        DeletionJobsOpen: { value: open, unit: 'Count' },
        DeletionOldestOpenSeconds: { value: result.oldestOpenSeconds, unit: 'Seconds' },
        StalePublishCleanupsFailed: { value: result.stalePublishes.failed, unit: 'Count' },
      },
    },
  );
  if (failed) {
    throw new SweepFailedError(
      `${result.failed} deletion job(s) and ${result.stalePublishes.failed} stale publish cleanup(s) failed in this sweep`,
    );
  }
  return result;
}

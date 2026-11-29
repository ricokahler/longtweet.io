import {
  sweepDeletions,
  type AccountStores,
  type SweepOptions,
  type SweepResult,
} from './accounts';
import type { Logger } from './logger';

// The scheduled job that finishes account deletions (see accounts.ts). It
// reports every run in one log line and makes failures loud:
//   - the invocation fails (SweepFailedError) when any job's run failed, so
//     the function's Errors metric shows it;
//   - the log line {"msg":"sweep", ...} carries the counts, for metric
//     filters such as { $.msg = "sweep" && $.failed > 0 };
//   - the same line publishes CloudWatch metrics (embedded metric format) in
//     the namespace LongTweet/<stage>: DeletionJobsFailed, DeletionJobsOpen
//     and DeletionOldestOpenSeconds.

export class SweepFailedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SweepFailedError';
  }
}

export const sweepMetricNamespace = (stage: string) => `LongTweet/${stage}`;

export async function runDeletionSweep(
  stores: AccountStores,
  logger: Logger,
  stage: string,
  now: () => number = Date.now,
  options: SweepOptions = {},
): Promise<SweepResult> {
  const started = performance.now();
  const durationMs = () => Math.round(performance.now() - started);
  let result: SweepResult;
  try {
    result = await sweepDeletions(stores, now, options);
  } catch (error) {
    // The sweep itself could not run (for example the table is unreachable).
    logger.log('error', 'sweep', {
      errorName: error instanceof Error ? error.name : 'unknown',
      durationMs: durationMs(),
    });
    throw error;
  }
  const open = result.pending + result.failed + result.deferred;
  logger.log(
    result.failed > 0 ? 'error' : 'info',
    'sweep',
    {
      finished: result.finished,
      pending: result.pending,
      failed: result.failed,
      deferred: result.deferred,
      oldestOpenSeconds: result.oldestOpenSeconds,
      ...(result.failures.length > 0 ? { failures: result.failures.join(',') } : {}),
      durationMs: durationMs(),
    },
    {
      namespace: sweepMetricNamespace(stage),
      values: {
        DeletionJobsFailed: { value: result.failed, unit: 'Count' },
        DeletionJobsOpen: { value: open, unit: 'Count' },
        DeletionOldestOpenSeconds: { value: result.oldestOpenSeconds, unit: 'Seconds' },
      },
    },
  );
  if (result.failed > 0) {
    throw new SweepFailedError(`${result.failed} account deletion job(s) failed in this sweep`);
  }
  return result;
}

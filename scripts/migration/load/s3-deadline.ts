import { StopRun } from './journal';

export const S3_REQUEST_TIMEOUT_MS = 60_000;

/** Bound the entire read, including pagination and response body consumption. */
export async function readForSettlement<T>(
  key: string,
  read: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const signal = AbortSignal.timeout(S3_REQUEST_TIMEOUT_MS);
  const stalled = new StopRun(
    `S3 could not verify ${key} before the read deadline. Retry with --resume`,
  );
  if (signal.aborted) throw stalled;
  let rejectDeadline!: (error: Error) => void;
  const deadline = new Promise<never>((_, reject) => {
    rejectDeadline = reject;
  });
  const onAbort = () => rejectDeadline(stalled);
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([read(signal), deadline]);
  } catch (err) {
    if (signal.aborted) throw stalled;
    throw err;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

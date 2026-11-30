// Throwaway accounts for the load tests: how many a run needs, how they are
// named, and how the recovery file that lists them is read.
//
// Plain JavaScript with no k6 or Node imports, so k6 (read.js, write.js,
// cleanup.js), the Node wrapper (load/run.mjs) and the unit tests share it.

/** Every load-test account starts with this, so cleanup never touches a real one. */
export const HANDLE_PREFIX = 'lt_load_';
export const HANDLE_PATTERN = /^lt_load_[a-z0-9]{12}$/;

/** Stay below the app's 30 posts per account per hour. */
export const POSTS_PER_ACCOUNT_PER_HOUR = 25;

/**
 * The app allows 10 sign-in or sign-up attempts per IP per 10 minutes. Each
 * account costs one sign-up and, during cleanup, one sign-in, so 4 accounts
 * use 8 attempts and leave room for one retry.
 */
export const MAX_ACCOUNTS = 4;

/** Accounts the write test needs for a rate and a duration. */
export function accountsForWrite(perMinute, durationMinutes) {
  const busiestHour = Math.min(perMinute * durationMinutes, perMinute * 60);
  return Math.max(1, Math.ceil(busiestHour / POSTS_PER_ACCOUNT_PER_HOUR));
}

export function newAccount() {
  const handle = `${HANDLE_PREFIX}${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const password = `${crypto.randomUUID()}-${crypto.randomUUID()}`;
  return { handle, password };
}

/**
 * Parses a recovery file written by load/run.mjs. Throws unless every entry
 * is a load-test account with a password.
 */
export function parseRecoveryFile(text) {
  const data = JSON.parse(text);
  if (!data || !Array.isArray(data.accounts) || data.accounts.length === 0) {
    throw new Error('The recovery file lists no accounts.');
  }
  for (const account of data.accounts) {
    if (!account || !HANDLE_PATTERN.test(account.handle) || typeof account.password !== 'string') {
      throw new Error('The recovery file has an entry that is not a load-test account.');
    }
  }
  return data;
}

/**
 * A counter's total from a k6 end-of-test summary, in either format:
 * the legacy one (`metrics.<name>.values.count`) or the machine-readable one
 * (`results.metrics[]` with `name` and `values.count`, k6 v2 with
 * --new-machine-readable-summary or K6_NEW_MACHINE_READABLE_SUMMARY).
 * Returns 0 when the counter is missing.
 */
export function counterTotal(summary, name) {
  const legacy = summary?.metrics?.[name]?.values?.count;
  if (typeof legacy === 'number') return legacy;
  const list = summary?.results?.metrics;
  if (Array.isArray(list)) {
    const found = list.find((m) => m && m.name === name);
    const count = found?.values?.count;
    if (typeof count === 'number') return count;
  }
  return 0;
}

/**
 * The completion marker cleanup.js writes, or null when the summary does not
 * prove that every recorded account is gone.
 */
export function cleanupMarker(summary, accountsFile, expected) {
  const complete = counterTotal(summary, 'cleanup_complete') === 1;
  const gone = counterTotal(summary, 'accounts_confirmed_gone');
  if (!complete || gone !== expected || expected < 1) return null;
  return JSON.stringify({ file: accountsFile, confirmed: gone });
}

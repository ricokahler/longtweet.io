/* global __ENV */
// Deletes the throwaway accounts a load test run recorded, and their posts.
// load/run.mjs runs it after every test; run it again by hand if it reported
// a problem:
//
//   node load/run.mjs cleanup --file load/.recovery/<file>.json
//
// For each recorded account it signs in again. An account that exists (even
// one whose sign-up response was lost) is emptied and deleted; one that does
// not exist (401) was never created or is already gone.
//
// Only when every account is confirmed gone does it write the completion
// marker (MARKER_FILE) that lets the wrapper remove the recovery file. Any
// unexpected error aborts the run with a non-zero exit and no marker.
import exec from 'k6/execution';
import { Counter } from 'k6/metrics';
import { assertStage, cleanUpAccount, readAccountsFile, signIn } from './lib/api.js';
import { parseTarget } from './lib/target.js';

const { origin } = parseTarget(__ENV.TARGET_URL);
const EXPECT_STAGE = __ENV.EXPECT_STAGE || 'staging';
const ACCOUNTS_FILE = __ENV.ACCOUNTS_FILE;
const MARKER_FILE = __ENV.MARKER_FILE || '';
// Only lt_load_ accounts are accepted, so this never touches a real account.
const ACCOUNTS = readAccountsFile(ACCOUNTS_FILE);

const confirmedGone = new Counter('accounts_confirmed_gone');
const allConfirmed = new Counter('cleanup_complete');

export const options = { vus: 1, iterations: 1, maxRedirects: 0 };

export default function () {
  try {
    assertStage(origin, EXPECT_STAGE);
    let remaining = 0;
    for (const { handle, password } of ACCOUNTS) {
      const { status, token } = signIn(origin, handle, password);
      if (status === 401) {
        console.log(`${handle}: gone (never created, or already deleted)`);
        confirmedGone.add(1);
        continue;
      }
      if (!token) {
        // For example 429 (sign-in rate limit): try again in 10 minutes.
        console.error(`${handle}: could not sign in to check it (${status})`);
        remaining += 1;
        continue;
      }
      const result = cleanUpAccount(origin, token, handle);
      console.log(`${handle}: ${JSON.stringify({ ...result, handle: undefined })}`);
      if (result.accountDeleted) confirmedGone.add(1);
      else remaining += 1;
    }
    if (remaining > 0) {
      exec.test.fail(`${remaining} throwaway account(s) may still exist`);
      return;
    }
    allConfirmed.add(1);
  } catch (error) {
    // A thrown error in an iteration would otherwise end with exit code 0.
    exec.test.abort(`Cleanup stopped: ${error}`);
  }
}

export function handleSummary(data) {
  const complete = data.metrics.cleanup_complete?.values?.count === 1;
  const gone = data.metrics.accounts_confirmed_gone?.values?.count ?? 0;
  const out = { stdout: '' };
  if (complete && gone === ACCOUNTS.length && MARKER_FILE) {
    out[MARKER_FILE] = JSON.stringify({ file: ACCOUNTS_FILE, confirmed: gone });
  }
  return out;
}

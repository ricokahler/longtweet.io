/* global __ENV */
// Deletes the throwaway accounts a load test run recorded, and their posts.
// load/run.mjs runs it after every test; run it again by hand if it reported
// a problem:
//
//   node load/run.mjs cleanup --file load/.recovery/<file>.json
//
// For each recorded account it signs in again. An account that exists (even
// one whose sign-up response was lost) is emptied and deleted; one that does
// not exist (401) was never created or is already gone. The run exits
// non-zero unless every account is confirmed gone.
import exec from 'k6/execution';
import { assertStage, cleanUpAccount, readAccountsFile, signIn } from './lib/api.js';
import { parseTarget } from './lib/target.js';

const { origin } = parseTarget(__ENV.TARGET_URL);
const EXPECT_STAGE = __ENV.EXPECT_STAGE || 'staging';
// Only lt_load_ accounts are accepted, so this never touches a real account.
const ACCOUNTS = readAccountsFile(__ENV.ACCOUNTS_FILE);

export const options = { vus: 1, iterations: 1, maxRedirects: 0 };

export default function () {
  assertStage(origin, EXPECT_STAGE);
  let remaining = 0;
  for (const { handle, password } of ACCOUNTS) {
    const { status, token } = signIn(origin, handle, password);
    if (status === 401) {
      console.log(`${handle}: gone (never created, or already deleted)`);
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
    if (!result.accountDeleted) remaining += 1;
  }
  // exec.test.fail sets a non-zero exit code; fail() here would only end the
  // iteration and the run would still exit 0.
  if (remaining > 0) exec.test.fail(`${remaining} throwaway account(s) may still exist`);
}

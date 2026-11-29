/* global __ENV */
// Removes one throwaway load-test account and its posts, for when a run was
// killed before its teardown ran. The read and write tests print the handle
// and password of every account they create.
//
//   k6 run -e TARGET_URL=https://<staging>.cloudfront.net -e HANDLE=lt_load_... -e PASSWORD=... load/cleanup.js
import { fail } from 'k6';
import exec from 'k6/execution';
import { assertStage, cleanUpAccount, signIn } from './lib/api.js';
import { parseTarget } from './lib/target.js';

const { origin } = parseTarget(__ENV.TARGET_URL);
const HANDLE = __ENV.HANDLE || '';
const PASSWORD = __ENV.PASSWORD || '';
const EXPECT_STAGE = __ENV.EXPECT_STAGE || 'staging';

if (!/^lt_load_[a-z0-9]+$/.test(HANDLE)) {
  // Only accounts the load tests created, never a real person's account.
  fail('HANDLE must be a load-test account (it starts with lt_load_).');
}
if (!PASSWORD) fail('Set PASSWORD.');

export const options = { vus: 1, iterations: 1, maxRedirects: 0 };

export default function () {
  assertStage(origin, EXPECT_STAGE);
  const token = signIn(origin, HANDLE, PASSWORD);
  const result = cleanUpAccount(origin, token, HANDLE);
  console.log(JSON.stringify(result));
  // exec.test.fail sets a non-zero exit code; fail() here would only end
  // the iteration and the run would still exit 0.
  if (!result.accountDeleted) exec.test.fail('Account was not deleted.');
}

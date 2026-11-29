/* global __ENV */
// Write-path load test: publishing at a steady, low rate.
//
// setup() creates throwaway accounts, the test publishes PUBLISH_PER_MINUTE
// posts a minute for DURATION_MINUTES, reads each new page back through
// CloudFront (publish-to-readable time), and teardown() deletes every post and
// account it created.
//
// Run it through the wrapper, which records every account before k6 starts
// and checks they are all gone afterwards:
//
//   node load/run.mjs write --target https://<staging distribution>.cloudfront.net
//
// Before any load, setup() asks the target its stage (GET /api/config) and
// stops unless it says EXPECT_STAGE (staging by default, never production).
//
// Settings (all optional): EXPECT_STAGE (staging), PUBLISH_PER_MINUTE (2), DURATION_MINUTES (10),
// POST_CHARS (2000), P95_PUBLISH_MS (1500). See docs/load-test.md.
//
// The app's own limits shape this test: 30 posts per account per hour and 10
// sign-in or sign-up attempts per IP per 10 minutes. The test spreads posts
// over enough accounts to stay under the first, and refuses to start if it
// would need more accounts than the second allows (see lib/accounts.js).
import { check, fail } from 'k6';
import exec from 'k6/execution';
import { Counter, Trend } from 'k6/metrics';
import {
  USER_AGENT,
  assertStage,
  cleanUpAccount,
  publish,
  samplePost,
  readAccountsFile,
  signUp,
  waitForStatus,
} from './lib/api.js';
import { accountsForWrite, MAX_ACCOUNTS } from './lib/accounts.js';
import { parseTarget, positiveNumber } from './lib/target.js';

// Runs in every VU and before anything is sent: a production URL stops here.
const { origin } = parseTarget(__ENV.TARGET_URL);
const EXPECT_STAGE = __ENV.EXPECT_STAGE || 'staging';
const PER_MINUTE = positiveNumber(__ENV.PUBLISH_PER_MINUTE, 2, 'PUBLISH_PER_MINUTE');
const DURATION_MINUTES = positiveNumber(__ENV.DURATION_MINUTES, 10, 'DURATION_MINUTES');
const POST_CHARS = Math.round(positiveNumber(__ENV.POST_CHARS, 2000, 'POST_CHARS'));
const P95_PUBLISH_MS = positiveNumber(__ENV.P95_PUBLISH_MS, 1500, 'P95_PUBLISH_MS');

const ACCOUNTS = accountsForWrite(PER_MINUTE, DURATION_MINUTES);
if (ACCOUNTS > MAX_ACCOUNTS) {
  fail(
    `PUBLISH_PER_MINUTE=${PER_MINUTE} needs ${ACCOUNTS} accounts, more than the ${MAX_ACCOUNTS} the sign-in rate limit allows from one IP. Lower the rate.`,
  );
}
const RECORDED = readAccountsFile(__ENV.ACCOUNTS_FILE);
if (RECORDED.length < ACCOUNTS) {
  fail(`The recovery file lists ${RECORDED.length} account(s); this run needs ${ACCOUNTS}.`);
}

const publishToReadable = new Trend('publish_to_readable', true);
const publishFailures = new Counter('publish_failures');

export const options = {
  maxRedirects: 0,
  userAgent: USER_AGENT,
  setupTimeout: '3m',
  teardownTimeout: '10m',
  scenarios: {
    publish: {
      executor: 'constant-arrival-rate',
      rate: PER_MINUTE,
      timeUnit: '1m',
      duration: `${DURATION_MINUTES}m`,
      preAllocatedVUs: 2,
      maxVUs: 10,
    },
  },
  thresholds: {
    'http_req_failed{name:publish}': ['rate<0.01'],
    'http_req_duration{name:publish}': [`p(95)<${P95_PUBLISH_MS}`],
    // From the publish response to the page being served by CloudFront.
    publish_to_readable: ['p(95)<5000'],
    'checks{scenario:publish}': ['rate>0.99'],
    // Every planned publish must run, or the rate was not tested.
    dropped_iterations: ['count<1'],
  },
};

export function setup() {
  assertStage(origin, EXPECT_STAGE);
  const accounts = [];
  try {
    for (const { handle, password } of RECORDED.slice(0, ACCOUNTS)) {
      // Recorded before this request: if the response is lost after the
      // server created the account, the wrapper's cleanup still deletes it.
      const token = signUp(origin, handle, password);
      accounts.push({ handle, token });
    }
  } catch (e) {
    console.error(`Setup failed, cleaning up: ${e}`);
    for (const a of accounts)
      console.log(JSON.stringify(cleanUpAccount(origin, a.token, a.handle)));
    throw e;
  }
  console.log(
    `Publishing ${PER_MINUTE}/min for ${DURATION_MINUTES} min (about ${Math.round(PER_MINUTE * DURATION_MINUTES)} posts) with ${ACCOUNTS} account(s)`,
  );
  return { accounts };
}

export default function (data) {
  const n = exec.scenario.iterationInTest;
  const account = data.accounts[n % data.accounts.length];
  const { res, id } = publish(origin, account.token, samplePost(POST_CHARS, `write test ${n + 1}`));
  const published = check(res, {
    'publish succeeded': (r) => r.status === 200 || r.status === 201,
    'publish returned a post id': () => typeof id === 'string' && /^[A-Za-z0-9_-]{9}$/.test(id),
  });
  if (!published) {
    publishFailures.add(1);
    return;
  }
  const ms = waitForStatus(origin, `/${id}`, 200, 30, { name: 'read-after-publish' });
  check(ms, { 'new post is readable within 30 s': (v) => v >= 0 });
  if (ms >= 0) publishToReadable.add(ms);
}

export function teardown(data) {
  let ok = true;
  for (const account of data.accounts) {
    const result = cleanUpAccount(origin, account.token, account.handle);
    console.log(`Cleanup: ${JSON.stringify(result)}`);
    if (!result.accountDeleted || result.postsDeleted !== result.postsFound) ok = false;
  }
  // Marks the run failed (non-zero exit) without skipping the rest; the
  // wrapper's cleanup pass tries again.
  if (!ok) exec.test.fail('Cleanup incomplete');
}

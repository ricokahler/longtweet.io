/* global __ENV */
// Read-path load test: post pages and the home page through CloudFront.
//
// Posts are unlisted, so the test reads only posts it publishes itself:
// setup() creates one throwaway account and a few posts, the test ramps reads
// of those pages (plus the home page and its assets) to PEAK_RPS, and
// teardown() deletes the posts and the account.
//
// Run it through the wrapper, which records the account before k6 starts and
// checks it is gone afterwards:
//
//   node load/run.mjs read --target https://<staging distribution>.cloudfront.net
//
// Before any load, setup() asks the target its stage (GET /api/config) and
// stops unless it says EXPECT_STAGE (staging by default, never production).
//
// Settings (all optional): EXPECT_STAGE (staging), PEAK_RPS (300), WARMUP_MINUTES (1),
// RAMP_MINUTES (2), HOLD_MINUTES (5), POSTS (5), P95_POST_MS (300),
// P95_HOME_MS (500). See docs/load-test.md.
import http from 'k6/http';
import { check, fail } from 'k6';
import exec from 'k6/execution';
import {
  USER_AGENT,
  assertStage,
  cleanUpAccount,
  params,
  publish,
  samplePost,
  readAccountsFile,
  signUp,
  waitForStatus,
} from './lib/api.js';
import { parseTarget, positiveNumber } from './lib/target.js';

// Runs in every VU and before anything is sent: a production URL stops here.
const { origin } = parseTarget(__ENV.TARGET_URL);
const EXPECT_STAGE = __ENV.EXPECT_STAGE || 'staging';
const ACCOUNTS = readAccountsFile(__ENV.ACCOUNTS_FILE);
const PEAK_RPS = positiveNumber(__ENV.PEAK_RPS, 300, 'PEAK_RPS');
const WARMUP_MINUTES = positiveNumber(__ENV.WARMUP_MINUTES, 1, 'WARMUP_MINUTES');
const RAMP_MINUTES = positiveNumber(__ENV.RAMP_MINUTES, 2, 'RAMP_MINUTES');
const HOLD_MINUTES = positiveNumber(__ENV.HOLD_MINUTES, 5, 'HOLD_MINUTES');
const POSTS = Math.round(positiveNumber(__ENV.POSTS, 5, 'POSTS'));
const P95_POST_MS = positiveNumber(__ENV.P95_POST_MS, 300, 'P95_POST_MS');
const P95_HOME_MS = positiveNumber(__ENV.P95_HOME_MS, 500, 'P95_HOME_MS');

if (POSTS > 25) fail('POSTS must be 25 or fewer (the app allows 30 posts per account per hour).');

export const options = {
  // Never follow a redirect: every request stays on the checked host.
  maxRedirects: 0,
  discardResponseBodies: true,
  userAgent: USER_AGENT,
  setupTimeout: '3m',
  teardownTimeout: '5m',
  scenarios: {
    reads: {
      executor: 'ramping-arrival-rate',
      startRate: Math.min(10, PEAK_RPS),
      timeUnit: '1s',
      preAllocatedVUs: Math.max(20, Math.ceil(PEAK_RPS / 5)),
      maxVUs: Math.max(100, PEAK_RPS * 2),
      stages: [
        { target: Math.ceil(PEAK_RPS / 4), duration: `${WARMUP_MINUTES}m` },
        { target: PEAK_RPS, duration: `${RAMP_MINUTES}m` },
        { target: PEAK_RPS, duration: `${HOLD_MINUTES}m` },
        { target: 0, duration: '30s' },
      ],
    },
  },
  thresholds: {
    // Setup and cleanup requests are excluded: only the read scenario counts.
    'http_req_failed{scenario:reads}': ['rate<0.01'],
    'http_req_duration{scenario:reads,page:post}': [`p(95)<${P95_POST_MS}`],
    'http_req_duration{scenario:reads,page:home}': [`p(95)<${P95_HOME_MS}`],
    'checks{scenario:reads}': ['rate>0.99'],
    // The run only counts if k6 kept up with the planned rate (under 1% dropped).
    dropped_iterations: [`count<${Math.ceil(PEAK_RPS * 60 * HOLD_MINUTES * 0.01)}`],
  },
};

export function setup() {
  assertStage(origin, EXPECT_STAGE);
  const [account] = ACCOUNTS;
  if (!account) throw new Error('The recovery file lists no account.');
  const { handle, password } = account;
  // If this times out after the server created the account, the wrapper's
  // cleanup pass still finds and deletes it (it is in the recovery file).
  const token = signUp(origin, handle, password);

  const ids = [];
  try {
    const sizes = [1500, 3000, 6000, 12000, 2500];
    for (let i = 0; i < POSTS; i += 1) {
      const { res, id } = publish(
        origin,
        token,
        samplePost(sizes[i % sizes.length], `read test ${i + 1}`),
        {
          name: 'setup:publish',
        },
      );
      if (!id) throw new Error(`Publish failed: ${res.status} ${res.body}`);
      ids.push(id);
    }
    for (const id of ids) {
      if (waitForStatus(origin, `/${id}`, 200, 60, { name: 'setup:wait-for-post' }) < 0) {
        throw new Error(`Post /${id} did not become readable within 60 s`);
      }
    }
  } catch (e) {
    console.error(`Setup failed, cleaning up: ${e}`);
    console.log(JSON.stringify(cleanUpAccount(origin, token, handle)));
    throw e;
  }

  // The home page's own assets, as a first visit would load them.
  const home = http.get(
    `${origin}/`,
    params({ responseType: 'text', tags: { name: 'setup:home' } }),
  );
  const assets = [];
  if (home.status === 200 && typeof home.body === 'string') {
    const re = /(?:src|href)="(\/assets\/[^"?#]+)"/g;
    let m;
    while ((m = re.exec(home.body)) !== null) {
      if (!assets.includes(m[1])) assets.push(m[1]);
    }
  }
  console.log(
    `Reading ${ids.length} posts, the home page and ${assets.length} assets, up to ${PEAK_RPS} requests/s`,
  );
  return { handle, token, ids, assets };
}

export default function (data) {
  // 85% post pages, 10% home page, 5% home page assets.
  const roll = Math.random();
  let page = roll < 0.85 ? 'post' : roll < 0.95 ? 'home' : 'asset';
  if (page === 'asset' && data.assets.length === 0) page = 'post';
  const n = exec.scenario.iterationInTest;
  const path =
    page === 'post'
      ? `/${data.ids[n % data.ids.length]}`
      : page === 'home'
        ? '/'
        : data.assets[n % data.assets.length];
  const res = http.get(`${origin}${path}`, params({ tags: { page, name: page } }));
  check(res, {
    'status is 200': (r) => r.status === 200,
    'has a content type': (r) => Boolean(r.headers['Content-Type']),
  });
}

export function teardown(data) {
  const result = cleanUpAccount(origin, data.token, data.handle);
  console.log(`Cleanup: ${JSON.stringify(result)}`);
  // Deleted posts must stop being served. Report, do not fail the run.
  for (const id of data.ids.slice(0, 3)) {
    const ms = waitForStatus(origin, `/${id}`, 404, 120, { name: 'cleanup:wait-for-404' });
    console.log(ms >= 0 ? `/${id} is gone after ${ms} ms` : `/${id} still served after 120 s`);
  }
  if (!result.accountDeleted || result.postsDeleted !== result.postsFound) {
    // Marks the run failed (non-zero exit) without skipping the rest; the
    // wrapper's cleanup pass tries again.
    exec.test.fail(`Cleanup incomplete for ${data.handle}`);
  }
}

// Small client for the Long Tweet API, used by the k6 scripts for setup and
// cleanup. Every URL is built from the origin that parseTarget() validated,
// and no request follows a redirect (set per request, because K6_MAX_REDIRECTS
// in the environment would override a script-wide option).
import http from 'k6/http';
import { sleep } from 'k6';
import { parseRecoveryFile } from './accounts.js';

export const USER_AGENT =
  'longtweet-load-test (k6; https://github.com/ricokahler/longtweet.io/blob/master/docs/load-test.md)';

const JSON_HEADERS = { 'Content-Type': 'application/json', 'User-Agent': USER_AGENT };

/** Per-request params. Redirects are never followed. */
export function params(extra) {
  return { ...extra, redirects: 0 };
}

function authHeaders(token) {
  return { ...JSON_HEADERS, Authorization: `Bearer ${token}` };
}

function ok(res) {
  return res.status >= 200 && res.status < 300;
}

function describe(res) {
  const body = typeof res.body === 'string' ? res.body.slice(0, 200) : '';
  return `${res.request.method} ${res.url} -> ${res.status} ${body}`;
}

/**
 * Asks the target which stage it is (GET /api/config, read only) and throws
 * unless it is `expected`. Production always refuses, whatever `expected`
 * says. A host check alone cannot tell that a bare cloudfront.net name is
 * production; the stack itself can.
 */
export function assertStage(origin, expected) {
  const res = http.get(
    `${origin}/api/config`,
    params({
      headers: { 'User-Agent': USER_AGENT },
      responseType: 'text',
      tags: { name: 'setup:stage-check' },
    }),
  );
  let stage;
  try {
    stage = res.status === 200 ? res.json('stage') : undefined;
  } catch {
    stage = undefined;
  }
  if (typeof stage !== 'string' || stage === '') {
    throw new Error(
      `Refusing to run: ${origin}/api/config does not report a stage (${res.status}).`,
    );
  }
  if (stage === 'production') {
    throw new Error(`Refusing to run: ${origin} reports stage "production".`);
  }
  if (stage !== expected) {
    throw new Error(
      `Refusing to run: ${origin} reports stage "${stage}", expected "${expected}" (set EXPECT_STAGE).`,
    );
  }
  return stage;
}

/**
 * The throwaway accounts for this run, from the recovery file that
 * load/run.mjs wrote before k6 started. Init context only (it uses open()).
 */
export function readAccountsFile(file) {
  if (!file) {
    throw new Error(
      'Run the load tests through the wrapper, which records every throwaway account first: node load/run.mjs <read|write> --target <url>',
    );
  }
  return parseRecoveryFile(open(file)).accounts;
}

/** Creates a local account and returns its session token. */
export function signUp(origin, handle, password) {
  const res = http.post(
    `${origin}/api/auth/local/sign-up`,
    JSON.stringify({ handle, password }),
    params({
      headers: JSON_HEADERS,
      responseType: 'text',
      tags: { name: 'setup:sign-up' },
    }),
  );
  if (!ok(res))
    throw new Error(`Sign-up failed (are sign-ups open on this stage?): ${describe(res)}`);
  const token = res.json('token');
  if (!token) throw new Error(`Sign-up returned no token: ${describe(res)}`);
  return token;
}

export function signIn(origin, handle, password) {
  const res = http.post(
    `${origin}/api/auth/local/sign-in`,
    JSON.stringify({ handle, password }),
    params({
      headers: JSON_HEADERS,
      responseType: 'text',
      tags: { name: 'cleanup:sign-in' },
    }),
  );
  // 401 means no such account: never created, or already deleted.
  const token = ok(res) ? res.json('token') : null;
  return { status: res.status, token: typeof token === 'string' ? token : null };
}

/**
 * Publishes a post and returns { res, id }. id is null when it failed.
 * The caller decides whether a failure is fatal.
 */
export function publish(origin, token, post, tags = { name: 'publish' }) {
  const res = http.post(
    `${origin}/api/posts`,
    JSON.stringify(post),
    params({
      headers: authHeaders(token),
      responseType: 'text',
      tags,
    }),
  );
  const id = ok(res) ? res.json('id') : null;
  return { res, id: typeof id === 'string' ? id : null };
}

/** The ids of the posts this account owns. */
export function listPostIds(origin, token) {
  const res = http.get(
    `${origin}/api/posts`,
    params({
      headers: authHeaders(token),
      responseType: 'text',
      tags: { name: 'cleanup:list-posts' },
    }),
  );
  if (!ok(res)) throw new Error(`Listing posts failed: ${describe(res)}`);
  const body = res.json();
  const posts = Array.isArray(body) ? body : body && Array.isArray(body.posts) ? body.posts : [];
  return posts.map((p) => p && p.id).filter((id) => typeof id === 'string');
}

export function deletePost(origin, token, id) {
  const res = http.del(
    `${origin}/api/posts/${encodeURIComponent(id)}`,
    null,
    params({
      headers: authHeaders(token),
      responseType: 'text',
      tags: { name: 'cleanup:delete-post' },
    }),
  );
  return ok(res) || res.status === 404;
}

/** Deletes the account, its sessions and any posts it still has. */
export function deleteAccount(origin, token) {
  const res = http.del(
    `${origin}/api/me`,
    null,
    params({
      headers: authHeaders(token),
      responseType: 'text',
      tags: { name: 'cleanup:delete-account' },
    }),
  );
  return ok(res);
}

/**
 * GETs a path until it returns the wanted status, or gives up.
 * Returns the milliseconds it took, or -1.
 */
export function waitForStatus(origin, path, wantStatus, timeoutSeconds, tags) {
  const started = Date.now();
  const options = params({
    headers: { 'User-Agent': USER_AGENT },
    responseType: 'none',
    tags,
    responseCallback: http.expectedStatuses(200, 403, 404),
  });
  while (Date.now() - started < timeoutSeconds * 1000) {
    const res = http.get(`${origin}${path}`, options);
    if (res.status === wantStatus) return Date.now() - started;
    sleep(0.5);
  }
  return -1;
}

/**
 * Removes a throwaway account and everything it published: deletes each post
 * (the normal delete path, which also clears the CDN copy), then the account.
 * Never throws, so one failure does not stop the rest of the cleanup.
 */
export function cleanUpAccount(origin, token, handle) {
  const result = { handle, postsFound: 0, postsDeleted: 0, accountDeleted: false, error: null };
  try {
    const ids = listPostIds(origin, token);
    result.postsFound = ids.length;
    for (const id of ids) {
      if (deletePost(origin, token, id)) result.postsDeleted += 1;
    }
    result.accountDeleted = deleteAccount(origin, token);
  } catch (e) {
    result.error = String(e);
    // Deleting the account removes its posts too, so still try that.
    try {
      result.accountDeleted = deleteAccount(origin, token);
    } catch (e2) {
      result.error += `; ${String(e2)}`;
    }
  }
  return result;
}

/** A post body of roughly `chars` characters of Markdown. */
export function samplePost(chars, label) {
  const paragraph =
    'This post was written by the Long Tweet load test and is deleted when the test ends. ' +
    'It has a few sentences of plain text, some *emphasis*, a [link](https://example.com) and a list.\n\n' +
    '- one\n- two\n- three\n\n';
  let markdown = `# ${label}\n\n`;
  while (markdown.length < chars) markdown += paragraph;
  return { title: `Load test: ${label}`, markdown: markdown.slice(0, chars), lang: 'en' };
}

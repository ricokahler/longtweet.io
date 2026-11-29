// Small client for the Long Tweet API, used by the k6 scripts for setup and
// cleanup. Every URL is built from the origin that parseTarget() validated.
import http from 'k6/http';
import { sleep } from 'k6';

export const USER_AGENT = 'longtweet-load-test (k6; https://github.com/ricokahler/longtweet.io/blob/master/docs/load-test.md)';

const JSON_HEADERS = { 'Content-Type': 'application/json', 'User-Agent': USER_AGENT };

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

/** A throwaway handle: 3 to 30 characters of [a-z0-9_]. */
export function throwawayHandle() {
  return `lt_load_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

export function throwawayPassword() {
  return `${crypto.randomUUID()}-${crypto.randomUUID()}`;
}

/** Creates a local account and returns its session token. */
export function signUp(origin, handle, password) {
  const res = http.post(`${origin}/api/auth/local/sign-up`, JSON.stringify({ handle, password }), {
    headers: JSON_HEADERS,
    responseType: 'text',
    tags: { name: 'setup:sign-up' },
  });
  if (!ok(res)) throw new Error(`Sign-up failed (are sign-ups open on this stage?): ${describe(res)}`);
  const token = res.json('token');
  if (!token) throw new Error(`Sign-up returned no token: ${describe(res)}`);
  return token;
}

export function signIn(origin, handle, password) {
  const res = http.post(`${origin}/api/auth/local/sign-in`, JSON.stringify({ handle, password }), {
    headers: JSON_HEADERS,
    responseType: 'text',
    tags: { name: 'cleanup:sign-in' },
  });
  if (!ok(res)) throw new Error(`Sign-in failed: ${describe(res)}`);
  return res.json('token');
}

/**
 * Publishes a post and returns { res, id }. id is null when it failed.
 * The caller decides whether a failure is fatal.
 */
export function publish(origin, token, post, tags = { name: 'publish' }) {
  const res = http.post(`${origin}/api/posts`, JSON.stringify(post), {
    headers: authHeaders(token),
    responseType: 'text',
    tags,
  });
  const id = ok(res) ? res.json('id') : null;
  return { res, id: typeof id === 'string' ? id : null };
}

/** The ids of the posts this account owns. */
export function listPostIds(origin, token) {
  const res = http.get(`${origin}/api/posts`, {
    headers: authHeaders(token),
    responseType: 'text',
    tags: { name: 'cleanup:list-posts' },
  });
  if (!ok(res)) throw new Error(`Listing posts failed: ${describe(res)}`);
  const body = res.json();
  const posts = Array.isArray(body) ? body : body && Array.isArray(body.posts) ? body.posts : [];
  return posts.map((p) => p && p.id).filter((id) => typeof id === 'string');
}

export function deletePost(origin, token, id) {
  const res = http.del(`${origin}/api/posts/${encodeURIComponent(id)}`, null, {
    headers: authHeaders(token),
    responseType: 'text',
    tags: { name: 'cleanup:delete-post' },
  });
  return ok(res) || res.status === 404;
}

/** Deletes the account, its sessions and any posts it still has. */
export function deleteAccount(origin, token) {
  const res = http.del(`${origin}/api/me`, null, {
    headers: authHeaders(token),
    responseType: 'text',
    tags: { name: 'cleanup:delete-account' },
  });
  return ok(res);
}

/**
 * GETs a path until it returns the wanted status, or gives up.
 * Returns the milliseconds it took, or -1.
 */
export function waitForStatus(origin, path, wantStatus, timeoutSeconds, tags) {
  const started = Date.now();
  const params = {
    headers: { 'User-Agent': USER_AGENT },
    responseType: 'none',
    tags,
    responseCallback: http.expectedStatuses(200, 403, 404),
  };
  while (Date.now() - started < timeoutSeconds * 1000) {
    const res = http.get(`${origin}${path}`, params);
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

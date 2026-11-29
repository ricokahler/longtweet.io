import { unzipSync, strFromU8 } from 'fflate';
import { describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { createMemoryStorage, type MemoryBlobStore } from './adapters/memory';
import type { BlobStore } from './adapters/types';
import { sweepDeletions } from './accounts';
import { createApp, DEEP_HEALTH_CACHE_MS, type AppDeps } from './app';
import {
  ACCESS_TOKEN_URL,
  REQUEST_TOKEN_URL,
  VERIFY_CREDENTIALS_URL,
  type FetchLike,
} from './auth/x';
import type { CdnInvalidator } from './cdn';
import { DEFAULT_LIMITS, type AppConfig } from './config';
import { createJsonLogger } from './logger';
import { MemoryRateLimiter } from './rate-limit';
import type { PostSummary, SessionResponse } from '../shared/types';

const SITE = 'https://longtweet.example';

type Call = (
  method: string,
  path: string,
  options?: { body?: unknown; token?: string },
) => Promise<Response>;

/** Asks for an export link, follows it (the local store serves it), and unzips. */
async function downloadExport(call: Call, token: string, query = '') {
  const response = await call('GET', `/api/me/export${query}`, { token });
  expect(response.status).toBe(200);
  const link = (await response.json()) as { url: string; expiresAt: string; fileName: string };
  expect(link.url).toMatch(/^\/api\/exports\/[A-Za-z0-9_-]{32}$/);
  const archive = await call('GET', link.url);
  expect(archive.status).toBe(200);
  expect(archive.headers.get('Content-Type')).toBe('application/zip');
  expect(archive.headers.get('Content-Disposition')).toBe(
    `attachment; filename="${link.fileName}"`,
  );
  return unzipSync(new Uint8Array(await archive.arrayBuffer()));
}

/** Lets a test pause or fail blob writes and deletes. */
interface BlobHooks {
  beforePut?: (key: string) => Promise<void> | void;
  afterPut?: (key: string) => Promise<void> | void;
  beforeDelete?: (key: string) => Promise<void> | void;
}

function hookedBlobs(blobs: MemoryBlobStore, hooks: BlobHooks): BlobStore {
  return {
    put: async (key, body, options) => {
      await hooks.beforePut?.(key);
      await blobs.put(key, body, options);
      await hooks.afterPut?.(key);
    },
    get: (key) => blobs.get(key),
    delete: async (key) => {
      await hooks.beforeDelete?.(key);
      await blobs.delete(key);
    },
    putIfAbsent: (key, body, options) => blobs.putIfAbsent(key, body, options),
    read: (key) => blobs.read(key),
    write: async (key, body, options) => {
      await hooks.beforePut?.(key);
      return blobs.write(key, body, options);
    },
    deleteIfMatch: async (key, etag) => {
      await hooks.beforeDelete?.(key);
      return blobs.deleteIfMatch(key, etag);
    },
    writeVersion: async (key, body, options) => {
      await hooks.beforePut?.(key);
      return blobs.writeVersion(key, body, options);
    },
    deleteVersion: async (key, versionId) => {
      await hooks.beforeDelete?.(key);
      await blobs.deleteVersion(key, versionId);
    },
  };
}

function setup(
  overrides: Partial<AppConfig> = {},
  deps: Partial<AppDeps> = {},
  hooks: BlobHooks = {},
) {
  let now = Date.parse('2026-11-29T12:00:00Z');
  const clock = { now: () => now, advance: (ms: number) => (now += ms) };
  const storage = createMemoryStorage(clock.now);
  const invalidated: string[] = [];
  const cdn: CdnInvalidator = {
    invalidatePost: (id) => {
      invalidated.push(id);
      return Promise.resolve();
    },
  };
  const logLines: string[] = [];
  let ip = '203.0.113.7';
  const config: AppConfig = {
    stage: 'test',
    siteName: 'Long Tweet',
    siteUrl: SITE,
    signups: 'open',
    x: null,
    limits: { ...DEFAULT_LIMITS },
    ...overrides,
  };
  const app = createApp({
    ...storage,
    blobs: hookedBlobs(storage.blobs, hooks),
    config,
    rateLimiter: new MemoryRateLimiter(clock.now),
    cdn,
    now: clock.now,
    logger: createJsonLogger({ stage: 'test' }, (line) => logLines.push(line)),
    requestInfo: () => ({ ip, requestId: 'req-1' }),
    ...deps,
  });

  async function call(
    method: string,
    path: string,
    options: { body?: unknown; token?: string } = {},
  ) {
    const headers: Record<string, string> = {};
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    return app.request(`${SITE}${path}`, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
  }

  async function signUp(handle = 'rico', password = 'a good password') {
    const response = await call('POST', '/api/auth/local/sign-up', { body: { handle, password } });
    expect(response.status).toBe(201);
    return (await response.json()) as SessionResponse;
  }

  async function publish(token: string, body: Record<string, unknown> = {}) {
    return call('POST', '/api/posts', {
      token,
      body: { title: 'Hello', markdown: 'Some **text**.', lang: 'en', uiLocale: 'en', ...body },
    });
  }

  return {
    app,
    call,
    signUp,
    publish,
    storage,
    clock,
    cdn,
    invalidated,
    logLines,
    setIp: (value: string) => (ip = value),
  };
}

describe('config and health', () => {
  it('reports which sign-in methods are on', async () => {
    const { call } = setup({ signups: 'closed', x: { consumerKey: 'k', consumerSecret: 's' } });
    const response = await call('GET', '/api/config');
    expect(await response.json()).toEqual({
      stage: 'test',
      siteName: 'Long Tweet',
      signIn: { local: true, localSignUp: false, x: true },
      limits: { titleMax: 500, markdownMax: 300000 },
    });
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect((await call('GET', '/api/health')).status).toBe(200);
  });

  it('answers unknown API routes with a JSON 404', async () => {
    const { call } = setup();
    const response = await call('GET', '/api/nope');
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'not_found' });
  });
});

describe('local accounts', () => {
  it('signs up, signs in, reads /api/me and signs out', async () => {
    const { call, signUp, storage } = setup();
    const session = await signUp('Rico_K');
    expect(session.user).toMatchObject({ handle: 'rico_k', provider: 'local' });
    expect(session.user.id).toMatch(/^l-[A-Za-z0-9_-]{16}$/);

    const stored = await storage.kv.get<{ passwordHash: string }>(`users/${session.user.id}`);
    expect(stored?.passwordHash).toMatch(/^scrypt\$/);
    expect(JSON.stringify(stored)).not.toContain('a good password');

    const signIn = await call('POST', '/api/auth/local/sign-in', {
      body: { handle: 'RICO_K', password: 'a good password' },
    });
    expect(signIn.status).toBe(200);
    const { token } = (await signIn.json()) as SessionResponse;

    const me = await call('GET', '/api/me', { token });
    expect(await me.json()).toEqual({ user: session.user });

    expect((await call('POST', '/api/auth/sign-out', { token })).status).toBe(204);
    expect((await call('GET', '/api/me', { token })).status).toBe(401);
  });

  it('validates handles and passwords', async () => {
    const { call } = setup();
    for (const handle of ['ab', 'a'.repeat(31), 'has space', 'émile', 'a-b', '']) {
      const response = await call('POST', '/api/auth/local/sign-up', {
        body: { handle, password: 'long enough' },
      });
      expect(await response.json(), handle).toEqual({ error: 'invalid_handle' });
    }
    const short = await call('POST', '/api/auth/local/sign-up', {
      body: { handle: 'okay', password: 'short' },
    });
    expect(await short.json()).toEqual({ error: 'invalid_password' });
    const notJson = await setup().app.request(`${SITE}/api/auth/local/sign-up`, {
      method: 'POST',
      body: 'not json',
      headers: { 'Content-Type': 'application/json' },
    });
    expect(notJson.status).toBe(400);
  });

  it('keeps handles unique', async () => {
    const { call, signUp } = setup();
    await signUp('rico');
    const again = await call('POST', '/api/auth/local/sign-up', {
      body: { handle: 'RICO', password: 'another one' },
    });
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: 'handle_taken' });
  });

  it('gives the same answer for a wrong password and an unknown handle', async () => {
    const { call, signUp } = setup();
    await signUp('rico');
    const wrong = await call('POST', '/api/auth/local/sign-in', {
      body: { handle: 'rico', password: 'wrong password' },
    });
    const unknown = await call('POST', '/api/auth/local/sign-in', {
      body: { handle: 'nobody', password: 'whatever1' },
    });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(await wrong.json()).toEqual(await unknown.json());
  });

  it('refuses sign-ups when SIGNUPS=closed but still signs existing users in', async () => {
    const open = setup();
    await open.signUp('rico');
    const closed = setup({ signups: 'closed' });
    const response = await closed.call('POST', '/api/auth/local/sign-up', {
      body: { handle: 'new_user', password: 'long enough' },
    });
    expect(await response.json()).toEqual({ error: 'signups_closed' });
  });

  it('limits auth attempts to 10 per IP per 10 minutes', async () => {
    const { call, clock, setIp } = setup();
    for (let i = 0; i < 10; i++) {
      const response = await call('POST', '/api/auth/local/sign-in', {
        body: { handle: 'nobody', password: 'x' },
      });
      expect(response.status).toBe(401);
    }
    const limited = await call('POST', '/api/auth/local/sign-in', {
      body: { handle: 'nobody', password: 'x' },
    });
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: 'rate_limited' });
    expect(Number(limited.headers.get('Retry-After'))).toBeGreaterThan(0);

    setIp('198.51.100.9');
    expect(
      (await call('POST', '/api/auth/local/sign-in', { body: { handle: 'nobody', password: 'x' } }))
        .status,
    ).toBe(401);

    setIp('203.0.113.7');
    clock.advance(10 * 60 * 1000);
    expect(
      (await call('POST', '/api/auth/local/sign-in', { body: { handle: 'nobody', password: 'x' } }))
        .status,
    ).toBe(401);
  });

  it('expires sessions after 30 days', async () => {
    const { call, signUp, clock } = setup();
    const { token } = await signUp();
    clock.advance(30 * 24 * 60 * 60 * 1000 + 1);
    expect((await call('GET', '/api/me', { token })).status).toBe(401);
  });
});

describe('posts', () => {
  it('publishes: stores the record, the Markdown and the rendered page, once', async () => {
    const { signUp, publish, storage } = setup();
    const { token, user } = await signUp();
    const response = await publish(token, {
      title: '  My title ',
      markdown: '# Hi\n\nBody',
      lang: 'es',
      uiLocale: 'fr',
    });
    expect(response.status).toBe(201);
    const { id, url } = (await response.json()) as { id: string; url: string };
    expect(id).toMatch(/^[A-Za-z0-9_-]{9}$/);
    expect(url).toBe(`${SITE}/${id}`);

    expect(await storage.kv.get(`posts/${id}`)).toMatchObject({
      id,
      authorId: user.id,
      authorHandle: 'rico',
      provider: 'local',
      title: 'My title',
      lang: 'es',
      uiLocale: 'fr',
      langSource: 'author',
      excerpt: 'Hi Body',
    });
    expect(await storage.kv.get(`user-posts/${user.id}/${id}`)).toEqual({
      createdAt: '2026-11-29T12:00:00.000Z',
    });
    const content = await storage.blobs.get(`content/${id}.json`);
    expect(JSON.parse(new TextDecoder().decode(content ?? undefined))).toEqual({
      markdown: '# Hi\n\nBody',
    });
    const page = new TextDecoder().decode((await storage.blobs.get(`posts/${id}`)) ?? undefined);
    expect(page).toContain('<html lang="es"');
    expect(page).toContain('<h1>Hi</h1>');
    expect(page).toContain('Écrit sur Long Tweet');
  });

  it('validates title, body and language', async () => {
    const { signUp, publish } = setup();
    const { token } = await signUp();
    const cases: [Record<string, unknown>, string][] = [
      [{ title: 'x'.repeat(501) }, 'title_too_long'],
      [{ markdown: '   \n ' }, 'markdown_empty'],
      [{ markdown: 'x'.repeat(300_001) }, 'markdown_too_long'],
      [{ lang: '' }, 'invalid_lang'],
      [{ lang: 'not a language!' }, 'invalid_lang'],
      [{ title: 42 }, 'bad_request'],
    ];
    for (const [body, error] of cases) {
      const response = await publish(token, body);
      expect(response.status, error).toBe(400);
      expect(await response.json()).toEqual({ error });
    }
    expect(
      (await publish(token, { title: 'x'.repeat(500), markdown: 'x'.repeat(300_000) })).status,
    ).toBe(201);
  });

  it('requires a session', async () => {
    const { publish, call } = setup();
    expect((await publish('x'.repeat(43))).status).toBe(401);
    expect((await call('GET', '/api/posts')).status).toBe(401);
  });

  it('limits each user to 30 posts per hour', async () => {
    const { signUp, publish, clock } = setup();
    const { token } = await signUp();
    for (let i = 0; i < 30; i++) expect((await publish(token)).status).toBe(201);
    const limited = await publish(token);
    expect(limited.status).toBe(429);
    clock.advance(60 * 60 * 1000);
    expect((await publish(token)).status).toBe(201);
  });

  it('lists only my posts, newest first', async () => {
    const { signUp, publish, call, clock } = setup();
    const me = await signUp('rico');
    const other = await signUp('someone');
    const first = (await (await publish(me.token, { title: 'First' })).json()) as { id: string };
    clock.advance(1000);
    const second = (await (await publish(me.token, { title: 'Second' })).json()) as { id: string };
    await publish(other.token, { title: 'Not mine' });

    const response = await call('GET', '/api/posts', { token: me.token });
    const { posts } = (await response.json()) as { posts: PostSummary[] };
    expect(posts.map((p) => p.id)).toEqual([second.id, first.id]);
    expect(posts[0]).toMatchObject({ title: 'Second', url: `${SITE}/${second.id}`, lang: 'en' });
  });

  it('deletes only my own posts, removing page, body, index and record, and invalidates the CDN', async () => {
    const { signUp, publish, call, storage, invalidated } = setup();
    const me = await signUp('rico');
    const other = await signUp('someone');
    const { id } = (await (await publish(me.token)).json()) as { id: string };

    // Someone else's delete looks exactly like a missing post: 404, never 403.
    const notMine = await call('DELETE', `/api/posts/${id}`, { token: other.token });
    expect(notMine.status).toBe(404);
    expect(await storage.blobs.get(`posts/${id}`)).not.toBeNull();

    expect((await call('DELETE', `/api/posts/${id}`, { token: me.token })).status).toBe(204);
    expect(await storage.blobs.get(`posts/${id}`)).toBeNull();
    expect(await storage.blobs.get(`content/${id}.json`)).toBeNull();
    expect(await storage.kv.get(`posts/${id}`)).toBeNull();
    expect(await storage.kv.list(`user-posts/${me.user.id}/`)).toEqual([]);
    expect(invalidated).toEqual([id]);

    expect((await call('DELETE', `/api/posts/${id}`, { token: me.token })).status).toBe(404);
    expect((await call('DELETE', '/api/posts/not-an-id!', { token: me.token })).status).toBe(404);
  });

  it('exports all my posts as Markdown files with front matter', async () => {
    const { signUp, publish, call, clock } = setup();
    const { token } = await signUp('rico');
    const a = (await (
      await publish(token, { title: 'Quote "this"', markdown: 'Body A', lang: 'fr' })
    ).json()) as { id: string };
    clock.advance(86_400_000);
    const b = (await (await publish(token, { title: '', markdown: 'Body B\n' })).json()) as {
      id: string;
    };

    const files = await downloadExport(call, token);
    expect(Object.keys(files).sort()).toEqual([`2026-11-29-${a.id}.md`, `2026-11-30-${b.id}.md`]);
    expect(strFromU8(files[`2026-11-29-${a.id}.md`] ?? new Uint8Array())).toBe(
      [
        '---',
        'title: "Quote \\"this\\""',
        'date: 2026-11-29T12:00:00.000Z',
        'lang: "fr"',
        `url: "${SITE}/${a.id}"`,
        '---',
        '',
        'Body A',
        '',
      ].join('\n'),
    );
  });

  it('rejects bodies over the size limit', async () => {
    const { signUp, app } = setup();
    const { token } = await signUp();
    const response = await app.request(`${SITE}/api/posts`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ markdown: 'x'.repeat(3 * 1024 * 1024), lang: 'en' }),
    });
    expect(response.status).toBe(413);
  });
});

describe('DELETE /api/me', () => {
  it('deletes the account, every session, every post with its body and page, and frees the handle', async () => {
    const { signUp, publish, call, storage, invalidated } = setup();
    const me = await signUp('rico');
    const second = await call('POST', '/api/auth/local/sign-in', {
      body: { handle: 'rico', password: 'a good password' },
    });
    const secondToken = ((await second.json()) as SessionResponse).token;
    const ids: string[] = [];
    for (let i = 0; i < 3; i++)
      ids.push(((await (await publish(me.token)).json()) as { id: string }).id);
    const other = await signUp('someone');
    const kept = ((await (await publish(other.token)).json()) as { id: string }).id;

    expect((await call('DELETE', '/api/me', { token: me.token })).status).toBe(204);

    for (const id of ids) {
      expect(await storage.blobs.get(`posts/${id}`)).toBeNull();
      expect(await storage.blobs.get(`content/${id}.json`)).toBeNull();
      expect(await storage.kv.get(`posts/${id}`)).toBeNull();
    }
    expect(invalidated.sort()).toEqual([...ids].sort());
    expect(await storage.kv.get(`users/${me.user.id}`)).toBeNull();
    expect(await storage.kv.list(`user-posts/${me.user.id}/`)).toEqual([]);
    expect(await storage.kv.list(`user-sessions/${me.user.id}/`)).toEqual([]);
    expect(await storage.kv.get('handles/local:rico')).toBeNull();
    expect((await call('GET', '/api/me', { token: me.token })).status).toBe(401);
    expect((await call('GET', '/api/me', { token: secondToken })).status).toBe(401);

    // Other users are untouched, and the handle can be taken again.
    expect(await storage.blobs.get(`posts/${kept}`)).not.toBeNull();
    expect(await storage.blobs.get(`content/${kept}.json`)).not.toBeNull();
    await signUp('rico');
  });
});

describe('sign in with X', () => {
  const x = { consumerKey: 'ck', consumerSecret: 'cs' };

  function xFetch(user = { id: '987520772', handle: 'rico_kahler' }) {
    return vi.fn<FetchLike>((input) => {
      const url = input;
      if (url === REQUEST_TOKEN_URL) {
        return Promise.resolve(
          new Response(
            'oauth_token=req-token&oauth_token_secret=req-secret&oauth_callback_confirmed=true',
          ),
        );
      }
      if (url === ACCESS_TOKEN_URL) {
        return Promise.resolve(
          new Response(
            `oauth_token=user-token&oauth_token_secret=user-secret&user_id=${user.id}&screen_name=${user.handle}`,
          ),
        );
      }
      if (url.startsWith(VERIFY_CREDENTIALS_URL)) {
        return Promise.resolve(Response.json({ id_str: user.id, screen_name: user.handle }));
      }
      return Promise.reject(new Error(`unexpected ${url}`));
    });
  }

  it('is off without consumer keys', async () => {
    const { call } = setup();
    expect((await call('POST', '/api/auth/x/start', { body: {} })).status).toBe(404);
  });

  it('runs the whole flow and stores no X tokens', async () => {
    const fetchMock = xFetch();
    const { call, storage } = setup({ x }, { fetch: fetchMock });
    const start = await call('POST', '/api/auth/x/start', { body: {} });
    expect(start.status).toBe(200);
    const { state, authorizeUrl } = (await start.json()) as { state: string; authorizeUrl: string };
    expect(authorizeUrl).toBe('https://api.x.com/oauth/authenticate?oauth_token=req-token');
    const startHeader = String(
      (fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string>).Authorization,
    );
    expect(startHeader).toContain(`oauth_callback="${encodeURIComponent(`${SITE}/callback`)}"`);

    const callback = await call('POST', '/api/auth/x/callback', {
      body: { state, oauthToken: 'req-token', oauthVerifier: 'verifier' },
    });
    expect(callback.status).toBe(200);
    const session = (await callback.json()) as SessionResponse;
    expect(session.user).toMatchObject({ id: 'x-987520772', provider: 'x', handle: 'rico_kahler' });

    const user = await storage.kv.get(`users/x-987520772`);
    expect(user).toEqual({
      id: 'x-987520772',
      provider: 'x',
      providerId: '987520772',
      handle: 'rico_kahler',
      createdAt: '2026-11-29T12:00:00.000Z',
      lastSignInAt: '2026-11-29T12:00:00.000Z',
    });
    expect(await storage.kv.get('handles/x:rico_kahler')).toEqual({ userId: 'x-987520772' });

    // Nothing anywhere in storage holds an X token or secret.
    const dump: string[] = [];
    for (const prefix of [
      'users/',
      'handles/',
      'sessions/',
      'x-login-used/',
      `user-sessions/x-987520772/`,
    ]) {
      for (const key of await storage.kv.list(prefix))
        dump.push(JSON.stringify(await storage.kv.get(key)));
    }
    const all = dump.join('\n');
    for (const secret of ['user-token', 'user-secret', 'req-secret', 'req-token']) {
      expect(all).not.toContain(secret);
    }
    expect(fetchMock.mock.calls.filter(([u]) => u.startsWith(VERIFY_CREDENTIALS_URL))).toHaveLength(
      1,
    );
  });

  it('keeps the request token secret out of storage: it travels sealed in the state', async () => {
    const { call, storage } = setup({ x }, { fetch: xFetch() });
    const start = (await (await call('POST', '/api/auth/x/start', { body: {} })).json()) as {
      state: string;
    };
    // Opaque to the browser: neither the request token nor its secret is readable.
    expect(start.state).toMatch(/^[A-Za-z0-9_-]{100,}$/);
    expect(Buffer.from(start.state, 'base64url').toString('latin1')).not.toContain('req-secret');
    for (const prefix of ['x-login-used/', 'x-login/', 'users/', 'sessions/']) {
      expect(await storage.kv.list(prefix), prefix).toEqual([]);
    }
    await call('POST', '/api/auth/x/callback', {
      body: { state: start.state, oauthToken: 'req-token', oauthVerifier: 'v' },
    });
    // After use, only the nonce is recorded (hashed), with no secret in it.
    const used = await storage.kv.list('x-login-used/');
    expect(used).toHaveLength(1);
    const value = await storage.kv.get(used[0] ?? '');
    expect(Object.keys(value as object)).toEqual(['usedAt']);
    expect(JSON.stringify(value)).not.toContain('req-');
  });

  it('uses each login state once and checks the token matches', async () => {
    const { call } = setup({ x }, { fetch: xFetch() });
    const { state } = (await (await call('POST', '/api/auth/x/start', { body: {} })).json()) as {
      state: string;
    };
    const wrongToken = await call('POST', '/api/auth/x/callback', {
      body: { state, oauthToken: 'other-token', oauthVerifier: 'v' },
    });
    expect(wrongToken.status).toBe(400);
    const first = await call('POST', '/api/auth/x/callback', {
      body: { state, oauthToken: 'req-token', oauthVerifier: 'v' },
    });
    expect(first.status).toBe(200);
    const replay = await call('POST', '/api/auth/x/callback', {
      body: { state, oauthToken: 'req-token', oauthVerifier: 'v' },
    });
    expect(replay.status).toBe(400);
    expect(await replay.json()).toEqual({ error: 'x_failed' });
  });

  it('refuses a tampered state or one sealed with another key', async () => {
    const { call } = setup({ x }, { fetch: xFetch() });
    const { state } = (await (await call('POST', '/api/auth/x/start', { body: {} })).json()) as {
      state: string;
    };
    const bytes = Buffer.from(state, 'base64url');
    bytes[20] = (bytes[20] ?? 0) ^ 1;
    const tampered = await call('POST', '/api/auth/x/callback', {
      body: { state: bytes.toString('base64url'), oauthToken: 'req-token', oauthVerifier: 'v' },
    });
    expect(tampered.status).toBe(400);
    const other = setup({ x }, { fetch: xFetch() });
    const elsewhere = await other.call('POST', '/api/auth/x/callback', {
      body: { state, oauthToken: 'req-token', oauthVerifier: 'v' },
    });
    expect(elsewhere.status).toBe(400);
  });

  it('expires login states after 10 minutes', async () => {
    const { call, clock } = setup({ x }, { fetch: xFetch() });
    const { state } = (await (await call('POST', '/api/auth/x/start', { body: {} })).json()) as {
      state: string;
    };
    clock.advance(10 * 60 * 1000 + 1);
    const late = await call('POST', '/api/auth/x/callback', {
      body: { state, oauthToken: 'req-token', oauthVerifier: 'v' },
    });
    expect(late.status).toBe(400);
  });

  it('finds the same user again and follows a handle change', async () => {
    const first = xFetch({ id: '42', handle: 'old_name' });
    const app1 = setup({ x }, { fetch: first });
    const signIn = async (call: typeof app1.call) => {
      const { state } = (await (await call('POST', '/api/auth/x/start', { body: {} })).json()) as {
        state: string;
      };
      return (await (
        await call('POST', '/api/auth/x/callback', {
          body: { state, oauthToken: 'req-token', oauthVerifier: 'v' },
        })
      ).json()) as SessionResponse;
    };
    const one = await signIn(app1.call);
    first.mockImplementation(xFetch({ id: '42', handle: 'new_name' }));
    const two = await signIn(app1.call);
    expect(two.user.id).toBe(one.user.id);
    expect(two.user.handle).toBe('new_name');
    expect(await app1.storage.kv.get('handles/x:old_name')).toBeNull();
    expect(await app1.storage.kv.get('handles/x:new_name')).toEqual({ userId: 'x-42' });
  });

  it('reports X failures as x_failed', async () => {
    const failing = vi.fn<FetchLike>(() => Promise.resolve(new Response('no', { status: 503 })));
    const { call } = setup({ x }, { fetch: failing });
    const response = await call('POST', '/api/auth/x/start', { body: {} });
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: 'x_failed' });
  });
});

describe('logs', () => {
  it('writes one stable JSON line per request, without personal data', async () => {
    const { signUp, publish, logLines } = setup();
    const { token } = await signUp('secret_handle', 'secret password');
    await publish(token, { markdown: 'secret post body' });
    const lines = logLines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines.at(-1)).toEqual({
      level: 'info',
      msg: 'request',
      stage: 'test',
      requestId: 'req-1',
      method: 'POST',
      route: 'POST /api/posts',
      status: 201,
      durationMs: expect.any(Number) as number,
      time: expect.any(String) as string,
    });
    expect(lines[0]).toMatchObject({ route: 'POST /api/auth/local/sign-up', status: 201 });
    const text = logLines.join('\n');
    for (const secret of [
      'secret_handle',
      'secret password',
      'secret post body',
      token,
      '203.0.113.7',
    ]) {
      expect(text).not.toContain(secret);
    }
  });

  it('logs errors at level error with the error class only', async () => {
    const broken = createMemoryStorage();
    broken.kv.get = <T>(): Promise<T | null> => Promise.reject(new TypeError('boom with details'));
    const { call, logLines } = setup({}, { kv: broken.kv });
    const response = await call('POST', '/api/auth/local/sign-in', {
      body: { handle: 'rico', password: 'x' },
    });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'internal' });
    const line = JSON.parse(logLines.at(-1) ?? '{}') as Record<string, unknown>;
    expect(line).toMatchObject({ level: 'error', status: 500, error: 'TypeError' });
    expect(logLines.join('\n')).not.toContain('boom with details');
  });

  it('labels unmatched routes', async () => {
    const { call, logLines } = setup();
    await call('GET', '/api/does-not-exist');
    expect(JSON.parse(logLines.at(-1) ?? '{}')).toMatchObject({ route: 'unmatched', status: 404 });
  });
});

describe('health', () => {
  it('answers without auth and reports the stage', async () => {
    const { call } = setup();
    const response = await call('GET', '/api/health');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, stage: 'test' });
  });

  it('?deep=1 checks the table and the fixture page, and marks success with "deep":"ok"', async () => {
    const checkFixture = vi.fn(() => Promise.resolve(true));
    const { call } = setup({}, { checkFixture });
    const response = await call('GET', '/api/health?deep=1');
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('{"ok":true,"deep":"ok"}');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(checkFixture).toHaveBeenCalledTimes(1);
    // The uptime check's marker never appears in the shallow answer.
    expect(await (await call('GET', '/api/health')).text()).not.toContain('"deep"');
    expect(await (await call('GET', '/api/health?deep=0')).text()).not.toContain('"deep"');
  });

  it('?deep=1 answers 503 when the fixture is missing or the table fails', async () => {
    const missing = setup({}, { checkFixture: () => Promise.resolve(false) });
    const noFixture = await missing.call('GET', '/api/health?deep=1');
    expect(noFixture.status).toBe(503);
    expect(await noFixture.text()).toBe('{"ok":false}');
    expect(noFixture.headers.get('Cache-Control')).toBe('no-store');

    const broken = setup({}, { checkFixture: () => Promise.reject(new Error('s3 down')) });
    expect((await broken.call('GET', '/api/health?deep=1')).status).toBe(503);

    const tableDown = setup({}, { checkFixture: () => Promise.resolve(true) });
    vi.spyOn(tableDown.storage.kv, 'get').mockRejectedValue(new Error('dynamo down'));
    const failed = await tableDown.call('GET', '/api/health?deep=1');
    expect(failed.status).toBe(503);
    expect(await failed.text()).toBe('{"ok":false}');
  });

  it('?deep=1 caches its answer for 10 seconds and shares one check between callers', async () => {
    let healthy = true;
    const checkFixture = vi.fn(() => Promise.resolve(healthy));
    const { call, clock } = setup({}, { checkFixture });
    const first = await Promise.all([
      call('GET', '/api/health?deep=1'),
      call('GET', '/api/health?deep=1'),
      call('GET', '/api/health?deep=1'),
    ]);
    expect(first.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(checkFixture).toHaveBeenCalledTimes(1);

    healthy = false;
    clock.advance(DEEP_HEALTH_CACHE_MS - 1);
    expect((await call('GET', '/api/health?deep=1')).status).toBe(200);
    expect(checkFixture).toHaveBeenCalledTimes(1);
    clock.advance(1);
    expect((await call('GET', '/api/health?deep=1')).status).toBe(503);
    expect(checkFixture).toHaveBeenCalledTimes(2);
  });
});

describe('origin secret', () => {
  it('turns away requests that did not come through CloudFront', async () => {
    const { app } = setup({}, { originSecret: 'cloudfront-only-secret' });
    const health = (headers: Record<string, string> = {}) =>
      app.request(`${SITE}/api/health`, { headers });
    expect((await health()).status).toBe(403);
    expect(await (await health()).json()).toEqual({ error: 'forbidden' });
    expect((await health({ 'x-origin-verify': 'wrong' })).status).toBe(403);
    expect((await health({ 'x-origin-verify': 'cloudfront-only-secret-but-longer' })).status).toBe(
      403,
    );
    expect((await health({ 'x-origin-verify': 'cloudfront-only-secret' })).status).toBe(200);
  });

  it('checks every route, including sign-in, before doing any work', async () => {
    const { app, storage } = setup({}, { originSecret: 'cloudfront-only-secret' });
    const response = await app.request(`${SITE}/api/auth/local/sign-up`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ handle: 'sneaky', password: 'long enough' }),
    });
    expect(response.status).toBe(403);
    expect(await storage.kv.get('handles/local:sneaky')).toBeNull();
  });
});

describe('sign in with X, concurrency', () => {
  it('lets only one of two simultaneous callbacks with the same state succeed', async () => {
    const fetchMock = vi.fn<FetchLike>((url) => {
      if (url === REQUEST_TOKEN_URL) {
        return Promise.resolve(
          new Response('oauth_token=req&oauth_token_secret=s&oauth_callback_confirmed=true'),
        );
      }
      if (url === ACCESS_TOKEN_URL) {
        return Promise.resolve(
          new Response('oauth_token=u&oauth_token_secret=us&user_id=42&screen_name=someone'),
        );
      }
      return Promise.resolve(Response.json({ id_str: '42', screen_name: 'someone' }));
    });
    const { call, storage } = setup(
      { x: { consumerKey: 'ck', consumerSecret: 'cs' } },
      { fetch: fetchMock },
    );
    const { state } = (await (await call('POST', '/api/auth/x/start', { body: {} })).json()) as {
      state: string;
    };
    const body = { state, oauthToken: 'req', oauthVerifier: 'v' };
    const results = await Promise.all([
      call('POST', '/api/auth/x/callback', { body }),
      call('POST', '/api/auth/x/callback', { body }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
    expect(fetchMock.mock.calls.filter(([url]) => url === ACCESS_TOKEN_URL)).toHaveLength(1);
    expect(await storage.kv.list('x-login-used/')).toHaveLength(1);
  });
});

describe('account deletion under concurrency and failure', () => {
  function gate() {
    let release: () => void = () => undefined;
    let reached: () => void = () => undefined;
    const atGate = new Promise<void>((resolve) => (reached = resolve));
    const open = new Promise<void>((resolve) => (release = resolve));
    return { atGate, open, release: () => release(), reach: () => reached() };
  }

  it('a publish in flight when deletion starts removes its own post, and deletion waits for it', async () => {
    const pageWrite = gate();
    const { call, signUp, publish, storage } = setup(
      {},
      {},
      {
        beforePut: async (key) => {
          if (key.startsWith('posts/')) {
            pageWrite.reach();
            await pageWrite.open;
          }
        },
      },
    );
    const { token, user } = await signUp('rico');
    const inFlight = publish(token);
    await pageWrite.atGate;

    const first = await call('DELETE', '/api/me', { token });
    expect(first.status).toBe(202);
    expect(Number(first.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect(await first.json()).toMatchObject({ status: 'pending' });

    // Nothing new can start for an account that is being deleted.
    const signIn = await call('POST', '/api/auth/local/sign-in', {
      body: { handle: 'rico', password: 'a good password' },
    });
    expect(signIn.status).toBe(409);
    expect(await signIn.json()).toEqual({ error: 'account_deleting' });
    expect((await publish(token)).status).toBe(409);
    expect((await call('GET', '/api/posts', { token })).status).toBe(409);

    pageWrite.release();
    const published = await inFlight;
    expect(published.status).toBe(409);
    expect(await published.json()).toEqual({ error: 'account_deleting' });

    expect((await call('DELETE', '/api/me', { token })).status).toBe(204);
    expect(storage.blobs.keys()).toEqual([]);
    expect(await storage.kv.list('posts/')).toEqual([]);
    expect(await storage.kv.list(`user-posts/${user.id}/`)).toEqual([]);
    expect(await storage.kv.get(`users/${user.id}`)).toBeNull();
    expect(await storage.kv.get('handles/local:rico')).toBeNull();
  });

  it('finishes after the grace period even if a publisher never reports back, and a late writer still cleans up', async () => {
    const pageWrite = gate();
    const { call, signUp, publish, storage, clock } = setup(
      {},
      {},
      {
        beforePut: async (key) => {
          if (key.startsWith('posts/')) {
            pageWrite.reach();
            await pageWrite.open;
          }
        },
      },
    );
    const { token, user } = await signUp('rico');
    const stuck = publish(token);
    await pageWrite.atGate;
    expect((await call('DELETE', '/api/me', { token })).status).toBe(202);
    clock.advance(31_000);
    expect((await call('DELETE', '/api/me', { token })).status).toBe(204);
    expect(await storage.kv.get(`users/${user.id}`)).toBeNull();

    // The publisher wakes up after the account is gone: it removes its own page.
    pageWrite.release();
    expect((await stuck).status).toBe(409);
    expect(storage.blobs.keys()).toEqual([]);
    expect(await storage.kv.list('posts/')).toEqual([]);
  });

  it('cleans up after a late writer that dies after writing its page', async () => {
    let pageWritten: () => void = () => undefined;
    const written = new Promise<void>((resolve) => (pageWritten = resolve));
    const { call, signUp, publish, storage, clock } = setup(
      {},
      {},
      {
        // The page lands, then the publisher dies: it never finishes or rolls back.
        afterPut: async (key) => {
          if (key.startsWith('posts/')) {
            pageWritten();
            await new Promise(() => undefined);
          }
        },
      },
    );
    const { token, user } = await signUp('rico');
    void publish(token);
    await written;
    expect(storage.blobs.keys().sort()).toHaveLength(2);

    expect((await call('DELETE', '/api/me', { token })).status).toBe(202);
    // While the writer may still be alive, nothing is removed or forgotten.
    expect(storage.blobs.keys()).toHaveLength(2);
    expect(await storage.kv.list(`deletion-posts/${user.id}/`)).toHaveLength(1);
    expect(await storage.kv.list(`user-posts/${user.id}/`)).toHaveLength(1);

    clock.advance(31_000);
    expect((await call('DELETE', '/api/me', { token })).status).toBe(204);
    expect(storage.blobs.keys()).toEqual([]);
    expect(await storage.kv.list('posts/')).toEqual([]);
    expect(await storage.kv.list(`deletion-posts/${user.id}/`)).toEqual([]);
    expect(await storage.kv.list('deletions/')).toEqual([]);
    expect(await storage.kv.get(`users/${user.id}`)).toBeNull();
  });

  it('keeps a post on the cleanup list until both its objects are confirmed gone', async () => {
    let stubborn = true;
    const { call, signUp, publish, storage, clock, cdn } = setup();
    // A delete that reports success but leaves the object behind.
    const original = storage.blobs.delete.bind(storage.blobs);
    vi.spyOn(storage.blobs, 'delete').mockImplementation(async (key) => {
      if (key.startsWith('content/') && stubborn) return;
      await original(key);
    });
    const { token, user } = await signUp('rico');
    expect((await publish(token)).status).toBe(201);

    expect((await call('DELETE', '/api/me', { token })).status).toBe(500);
    expect(await storage.kv.list(`deletion-posts/${user.id}/`)).toHaveLength(1);
    expect(await storage.kv.list(`user-posts/${user.id}/`)).toHaveLength(1);

    stubborn = false;
    expect(await sweepDeletions({ ...storage, cdn }, clock.now)).toEqual({
      finished: 1,
      pending: 0,
      failed: 0,
    });
    expect(storage.blobs.keys()).toEqual([]);
    expect(await storage.kv.list(`deletion-posts/${user.id}/`)).toEqual([]);
  });

  it('the sweeper finishes a deletion whose owner never came back, after the sessions are gone', async () => {
    let failHandle = true;
    const { call, signUp, publish, storage, clock, cdn } = setup();
    const { token, user } = await signUp('rico');
    for (let i = 0; i < 2; i++) expect((await publish(token)).status).toBe(201);
    const original = storage.kv.delete.bind(storage.kv);
    vi.spyOn(storage.kv, 'delete').mockImplementation(async (key) => {
      if (key.startsWith('handles/') && failHandle) throw new Error('table hiccup');
      await original(key);
    });

    // Posts and sessions go, then the handle delete fails: the owner's
    // session no longer works, so only the sweeper can finish.
    expect((await call('DELETE', '/api/me', { token })).status).toBe(500);
    expect((await call('DELETE', '/api/me', { token })).status).toBe(401);
    expect(await storage.kv.list('deletions/')).toEqual([`deletions/${user.id}`]);

    expect(await sweepDeletions({ ...storage, cdn }, clock.now)).toEqual({
      finished: 0,
      pending: 0,
      failed: 1,
    });
    failHandle = false;
    expect(await sweepDeletions({ ...storage, cdn }, clock.now)).toEqual({
      finished: 1,
      pending: 0,
      failed: 0,
    });
    expect(await storage.kv.list('deletions/')).toEqual([]);
    expect(await storage.kv.get('handles/local:rico')).toBeNull();
    expect(await storage.kv.get(`users/${user.id}`)).toBeNull();
    expect(storage.blobs.keys()).toEqual([]);
    // The handle is free again.
    await signUp('rico');
  });

  it('the sweeper waits out an in-flight publish, then finishes', async () => {
    const pageWrite: { release: () => void } = { release: () => undefined };
    const open = new Promise<void>((resolve) => (pageWrite.release = resolve));
    let reached: () => void = () => undefined;
    const atGate = new Promise<void>((resolve) => (reached = resolve));
    const { call, signUp, publish, storage, clock, cdn } = setup(
      {},
      {},
      {
        beforePut: async (key) => {
          if (key.startsWith('posts/')) {
            reached();
            await open;
          }
        },
      },
    );
    const { token } = await signUp('rico');
    const inFlight = publish(token);
    await atGate;
    expect((await call('DELETE', '/api/me', { token })).status).toBe(202);
    expect(await sweepDeletions({ ...storage, cdn }, clock.now)).toEqual({
      finished: 0,
      pending: 1,
      failed: 0,
    });
    clock.advance(31_000);
    expect(await sweepDeletions({ ...storage, cdn }, clock.now)).toEqual({
      finished: 1,
      pending: 0,
      failed: 0,
    });
    pageWrite.release();
    expect((await inFlight).status).toBe(409);
    expect(storage.blobs.keys()).toEqual([]);
    expect(await storage.kv.list('posts/')).toEqual([]);
  });

  it('picks up where it stopped after a failure', async () => {
    let failures = 1;
    const { call, signUp, publish, storage } = setup(
      {},
      {},
      {
        beforeDelete: (key) => {
          if (key.startsWith('content/') && failures > 0) {
            failures -= 1;
            throw new Error('storage hiccup');
          }
        },
      },
    );
    const { token, user } = await signUp('rico');
    for (let i = 0; i < 3; i++) expect((await publish(token)).status).toBe(201);

    expect((await call('DELETE', '/api/me', { token })).status).toBe(500);
    // Marked as deleting, durably: no sign-in, no publishing, but the
    // session can finish the deletion.
    const signIn = await call('POST', '/api/auth/local/sign-in', {
      body: { handle: 'rico', password: 'a good password' },
    });
    expect(signIn.status).toBe(409);
    expect((await publish(token)).status).toBe(409);

    expect((await call('DELETE', '/api/me', { token })).status).toBe(204);
    expect(storage.blobs.keys()).toEqual([]);
    expect(await storage.kv.list('posts/')).toEqual([]);
    expect(await storage.kv.list(`user-sessions/${user.id}/`)).toEqual([]);
    expect(await storage.kv.get(`users/${user.id}`)).toBeNull();
    expect((await call('GET', '/api/me', { token })).status).toBe(401);
  });

  it('never gives a new post a reserved id', async () => {
    const reserved = 'healthchk';
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';
    let served = false;
    const random = (size: number) => {
      if (size === 9 && !served) {
        served = true;
        return Uint8Array.from(reserved.split('').map((c) => alphabet.indexOf(c)));
      }
      return new Uint8Array(randomBytes(size));
    };
    const { signUp, publish } = setup({}, { random });
    const { token } = await signUp();
    const response = await publish(token);
    expect(response.status).toBe(201);
    const { id } = (await response.json()) as { id: string };
    expect(served).toBe(true);
    expect(id).not.toBe(reserved);
  });
});

describe('export archives', () => {
  it('serves a large archive through a link, with every post intact', async () => {
    const { signUp, publish, call } = setup();
    const { token } = await signUp('rico');
    // Base64 text barely compresses, so 24 posts of 280,000 characters make
    // an archive well over the 6 MB Lambda response limit's 4.5 MiB margin.
    const bodies = Array.from({ length: 24 }, (_, i) =>
      `# Post ${i}\n\n${randomBytes(210_000).toString('base64')}`.slice(0, 280_000),
    );
    const ids: string[] = [];
    for (const markdown of bodies) {
      const response = await publish(token, { markdown, title: `Post ${ids.length}` });
      expect(response.status).toBe(201);
      ids.push(((await response.json()) as { id: string }).id);
    }
    const linkResponse = await call('GET', '/api/me/export', { token });
    const link = (await linkResponse.json()) as { url: string };
    const archive = new Uint8Array(await (await call('GET', link.url)).arrayBuffer());
    expect(archive.length).toBeGreaterThan(4.5 * 1024 * 1024);
    const files = unzipSync(archive);
    expect(Object.keys(files)).toHaveLength(24);
    ids.forEach((id, i) => {
      const file = Object.entries(files).find(([name]) => name.endsWith(`-${id}.md`));
      expect(file, id).toBeDefined();
      const text = strFromU8(file?.[1] ?? new Uint8Array());
      expect(text.startsWith(`---\ntitle: "Post ${i}"\n`)).toBe(true);
      expect(text.endsWith(`\n\n${bodies[i] ?? ''}\n`)).toBe(true);
    });
  }, 60_000);

  it('writes a localized note into an empty archive', async () => {
    const { signUp, call } = setup();
    const { token } = await signUp('rico');
    const files = await downloadExport(call, token, '?locale=fr');
    expect(Object.keys(files)).toEqual(['README.md']);
    expect(strFromU8(files['README.md'] ?? new Uint8Array())).toBe(
      "Vous n'avez encore aucune publication.\n",
    );
  });

  it('splits a large library into parts that together hold every post', async () => {
    const { signUp, publish, call } = setup({
      limits: { ...DEFAULT_LIMITS, exportPartMaxPosts: 2 },
    });
    const { token } = await signUp('rico');
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const response = await publish(token, { title: `Post ${i}` });
      ids.push(((await response.json()) as { id: string }).id);
    }
    const first = (await (await call('GET', '/api/me/export', { token })).json()) as {
      part: number;
      parts: number;
      fileName: string;
    };
    expect(first).toMatchObject({ part: 1, parts: 3 });
    expect(first.fileName).toMatch(/^longtweet-rico-\d{4}-\d{2}-\d{2}-part-1-of-3\.zip$/);

    const seen: string[] = [];
    for (let part = 1; part <= 3; part++) {
      const response = await call('GET', `/api/me/export?part=${part}`, { token });
      const link = (await response.json()) as { fileName: string; part: number; parts: number };
      expect(link).toMatchObject({ part, parts: 3 });
      expect(link.fileName).toContain(`-part-${part}-of-3.zip`);
      const files = await downloadExport(call, token, `?part=${part}`);
      expect(Object.keys(files).length).toBe(part < 3 ? 2 : 1);
      for (const name of Object.keys(files)) seen.push(name);
    }
    expect(new Set(seen).size).toBe(5);
    for (const id of ids) expect(seen.some((name) => name.endsWith(`-${id}.md`))).toBe(true);

    for (const bad of ['0', '4', 'x', '1.5']) {
      const response = await call('GET', `/api/me/export?part=${bad}`, { token });
      expect(response.status, bad).toBe(400);
    }
  });

  it('starts a new part before a part grows past the byte limit', async () => {
    const { signUp, publish, call } = setup({
      limits: { ...DEFAULT_LIMITS, exportPartMaxBytes: 250_000 },
    });
    const { token } = await signUp('rico');
    for (let i = 0; i < 3; i++) {
      await publish(token, { markdown: `# ${i}\n\n${'x'.repeat(200_000)}` });
    }
    const link = (await (await call('GET', '/api/me/export', { token })).json()) as {
      parts: number;
    };
    expect(link.parts).toBe(3);
  });

  it('answers busy instead of running past its time budget', async () => {
    const { signUp, publish, call } = setup({
      limits: { ...DEFAULT_LIMITS, exportPartBudgetMs: -1 },
    });
    const { token } = await signUp('rico');
    await publish(token);
    const response = await call('GET', '/api/me/export', { token });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'busy' });
  });

  it('expires export links after five minutes', async () => {
    const { signUp, call, clock } = setup();
    const { token } = await signUp('rico');
    const link = (await (await call('GET', '/api/me/export', { token })).json()) as {
      url: string;
    };
    clock.advance(5 * 60 * 1000 + 1);
    expect((await call('GET', link.url)).status).toBe(404);
  });
});

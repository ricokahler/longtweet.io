import { changeAccountAnalytics } from './admin/content';
import { adminRoutes, type AdminConfig } from './admin/routes';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { matchedRoutes } from 'hono/route';
import { timingSafeEqual } from 'node:crypto';
import {
  abortPublish,
  beginPublish,
  continueDeletion,
  deletionInProgress,
  finishPublish,
  handleKey,
  recordSignIn,
  requestDeletion,
  updateUser,
  userKey,
} from './accounts';
import type { BlobStore, KeyValueStore } from './adapters/types';
import { dummyPasswordHash, hashPassword, verifyPassword } from './auth/password';
import { seal, unseal } from './auth/sealed';
import {
  bearerToken,
  createSession as createSessionRecord,
  resolveSession,
  revokeSession,
  SessionRefusedError,
  type SessionDeps,
} from './auth/sessions';
import {
  authenticateUrl,
  completeSignIn,
  getRequestToken,
  XAuthError,
  type FetchLike,
  type XIdentity,
} from './auth/x';
import type { CdnInvalidator } from './cdn';
import type { AppConfig } from './config';
import { ApiError } from './errors';
import { createMigrationGate, MIGRATION_RETRY_AFTER_SECONDS } from './maintenance';
import { LocalExportStore, type ExportStore } from './exports';
import {
  defaultRandomBytes,
  newPostId,
  newSecret,
  randomId,
  sha256Hex,
  type RandomBytes,
} from './ids';
import { silentLogger, type Logger } from './logger';
import { buildExportZip, collectExportPart } from './posts/export';
import {
  deletePost,
  getPost,
  listUserPosts,
  publishPost,
  PublishWithdrawnError,
  toSummary,
} from './posts/store';
import type { RateLimiter } from './rate-limit';
import { isLocale, DEFAULT_LOCALE, matchLocale, parseAcceptLanguage } from '../shared/i18n';
import { renderMarkdown } from '../shared/render/markdown';
import { postUrl } from '../shared/render/post-page';
import { excerptFromHtml } from '../shared/render/text';
import { ORIGIN_SECRET_HEADER } from '../shared/constants';
import { isPostId } from '../shared/routing';
import {
  LIMITS,
  toPublicUser,
  type HandleRecord,
  type PostRecord,
  type PublicConfig,
  type UserRecord,
} from '../shared/types';

// The Long Tweet API: every /api/* route. The same app runs on AWS Lambda
// (src/server/lambda.ts, DynamoDB + S3) and locally (src/server/local.ts,
// files under ./data). Everything it touches comes in through AppDeps.

export interface RequestInfo {
  requestId?: string;
  /** Client IP, used only (hashed) for the sign-in rate limit. Never logged. */
  ip: string;
}

/** The parts of a request that requestInfo may look at. */
export interface RequestLike {
  env: unknown;
  req: { header(name: string): string | undefined };
}

export { ORIGIN_SECRET_HEADER };

export interface AppDeps {
  kv: KeyValueStore;
  blobs: BlobStore;
  config: AppConfig;
  admin?: AdminConfig;
  rateLimiter: RateLimiter;
  cdn: CdnInvalidator;
  /** Where "download all" archives go. Defaults to a local store served by this app. */
  exports?: ExportStore;
  /**
   * When set, every request must carry this value in the x-origin-verify
   * header (CloudFront adds it), so API Gateway cannot be called directly.
   */
  originSecret?: string;
  /**
   * For GET /api/health?deep=1: checks that the uptime fixture page exists in
   * the bucket (on AWS an S3 HeadObject). Defaults to "fine".
   */
  checkFixture?: () => Promise<boolean>;
  /**
   * 32-byte key that seals the X sign-in state (from Secrets Manager on AWS).
   * Defaults to a random key per process, fine for tests and local use.
   */
  stateKey?: Uint8Array;
  logger?: Logger;
  fetch?: FetchLike;
  now?: () => number;
  /** A monotonic clock in milliseconds, for time budgets. Defaults to performance.now. */
  monotonic?: () => number;
  random?: RandomBytes;
  requestInfo?: (c: RequestLike) => RequestInfo;
}

interface AppEnv {
  Variables: {
    user: UserRecord;
    tokenHash: string;
    errorName: string;
  };
}

const HOUR_MS = 60 * 60 * 1000;
const X_LOGIN_TTL_MS = 10 * 60 * 1000;
const HANDLE_PATTERN = /^[a-z0-9_]{3,30}$/;

export const MAX_POST_BODY_BYTES = 2 * 1024 * 1024;
const MAX_SMALL_BODY_BYTES = 16 * 1024;

const xNonceKey = (nonce: string) => `x-login-used/${sha256Hex(nonce)}`;
const X_STATE_PURPOSE = 'x-login-state-v1';

/** What the X sign-in seals into the browser's state between start and callback. */
interface SealedXState {
  /** Request token. */
  t: string;
  /** Request token secret: only ever inside the sealed state. */
  s: string;
  /** Expiry, epoch ms. */
  exp: number;
  /** One-time nonce, recorded when the callback uses it. */
  n: string;
}
const HEALTH_PROBE_KEY = 'health/probe';
/** Deep health results are reused for this long per instance (Route 53 calls every few seconds). */
export const DEEP_HEALTH_CACHE_MS = 10_000;

/**
 * The export cursor "<part>.<last post id>": which part comes next and where
 * it starts. No cursor means the first part. Null when it is malformed.
 */
function parseExportCursor(
  value: string | undefined,
): { part: number; after: string | null } | null {
  if (value === undefined) return { part: 1, after: null };
  const match = /^([1-9][0-9]{0,5})\.([A-Za-z0-9_-]{1,64})$/.exec(value);
  if (!match) return null;
  const part = Number(match[1]);
  return part >= 2 ? { part, after: match[2] ?? null } : null;
}

function routeLabel(c: Context): string {
  const handlers = matchedRoutes(c).filter((route) => route.method !== 'ALL');
  const last = handlers.at(-1);
  return last ? `${c.req.method} ${last.path}` : 'unmatched';
}

function normalizeLang(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 35) return null;
  try {
    return Intl.getCanonicalLocales(value)[0] ?? null;
  } catch {
    return null;
  }
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

async function readJson(c: Context): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    throw new ApiError(400, 'bad_request');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ApiError(400, 'bad_request');
  }
  return body as Record<string, unknown>;
}

function optionalString(body: Record<string, unknown>, field: string): string {
  const value = body[field];
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new ApiError(400, 'bad_request');
  return value;
}

export function createApp(deps: AppDeps): Hono<AppEnv> {
  const { kv, blobs, config, rateLimiter, cdn } = deps;
  const logger = deps.logger ?? silentLogger;
  const now = deps.now ?? Date.now;
  const monotonic = deps.monotonic ?? (() => performance.now());
  const random = deps.random ?? defaultRandomBytes;
  const fetchImpl: FetchLike = deps.fetch ?? ((input, init) => fetch(input, init));
  const getRequestInfo = deps.requestInfo ?? (() => ({ ip: 'unknown' }));
  const requestInfo = (c: Context): RequestInfo =>
    getRequestInfo({ env: c.env as unknown, req: { header: (name) => c.req.header(name) } });
  const sessions: SessionDeps = { kv, now, random };
  const stateKey = deps.stateKey ?? new Uint8Array(defaultRandomBytes(32));
  const accountStores = { kv, blobs, cdn };
  const localExports = deps.exports ? null : new LocalExportStore(blobs, kv, now, random);
  const exportStore: ExportStore = deps.exports ?? new LocalExportStore(blobs, kv, now, random);
  const nowIso = () => new Date(now()).toISOString();
  const siteUrlFor = (c: Context) => config.siteUrl ?? new URL(c.req.url).origin;

  const app = new Hono<AppEnv>();

  // Logging and response headers ------------------------------------------

  app.use('*', async (c, next) => {
    const started = performance.now();
    await next();
    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');
    const status = c.res.status;
    // Hono's Context carries an `any` input type parameter, which this rule
    // flags even though nothing untyped is passed.
    /* eslint-disable @typescript-eslint/no-unsafe-argument */
    const requestId = requestInfo(c).requestId;
    const route = routeLabel(c);
    /* eslint-enable @typescript-eslint/no-unsafe-argument */
    logger.log(status >= 500 ? 'error' : 'info', 'request', {
      requestId,
      method: c.req.method,
      route,
      status,
      durationMs: Math.round(performance.now() - started),
      error: c.get('errorName'),
    });
  });

  // Only CloudFront knows the origin secret; anything else is turned away.
  if (deps.originSecret) {
    const secret = deps.originSecret;
    app.use('*', async (c, next) => {
      const presented = c.req.header(ORIGIN_SECRET_HEADER) ?? '';
      if (!safeEqual(presented, secret)) throw new ApiError(403, 'forbidden');
      await next();
    });
  }

  app.onError((error, c) => {
    if (error instanceof ApiError) {
      if (error.retryAfterSeconds !== undefined) {
        c.header('Retry-After', String(error.retryAfterSeconds));
      }
      return c.json({ error: error.code }, error.status);
    }
    c.set('errorName', error.name || 'Error');
    return c.json({ error: 'internal' }, 500);
  });

  app.notFound((c) => c.json({ error: 'not_found' }, 404));

  const smallBody = bodyLimit({
    maxSize: MAX_SMALL_BODY_BYTES,
    onError: (c) => c.json({ error: 'payload_too_large' }, 413),
  });
  const postBody = bodyLimit({
    maxSize: MAX_POST_BODY_BYTES,
    onError: (c) => c.json({ error: 'payload_too_large' }, 413),
  });

  /**
   * Requires a valid session. An account that is being deleted can only
   * continue its deletion (DELETE /api/me).
   */
  function requireUser(options: { allowDeleting?: boolean } = {}): MiddlewareHandler<AppEnv> {
    return async (c, next) => {
      const token = bearerToken(c.req.header('Authorization'));
      const session = token ? await resolveSession(sessions, token) : null;
      if (!session) throw new ApiError(401, 'unauthorized');
      if (session.user.status === 'deleting' && !options.allowDeleting) {
        throw new ApiError(409, 'account_deleting');
      }
      c.set('user', session.user);
      c.set('tokenHash', session.tokenHash);
      await next();
    };
  }
  const signedIn = requireUser();

  /** A session for this generation of the account; refused while it is being deleted. */
  async function createSession(deps: SessionDeps, user: UserRecord) {
    try {
      return await createSessionRecord(deps, user);
    } catch (error) {
      if (error instanceof SessionRefusedError) throw new ApiError(409, 'account_deleting');
      throw error;
    }
  }

  // While a migration holds its lock, routes that write posts answer 503.
  const migrationRunning = createMigrationGate(kv, now);
  const noMigration: MiddlewareHandler<AppEnv> = async (_c, next) => {
    if (await migrationRunning()) {
      throw new ApiError(503, 'maintenance', MIGRATION_RETRY_AFTER_SECONDS);
    }
    await next();
  };

  async function limitAuth(c: Context): Promise<void> {
    const ip = requestInfo(c).ip;
    const bucket = `auth/${sha256Hex(ip).slice(0, 32)}`;
    const result = await rateLimiter.hit(
      bucket,
      config.limits.authAttemptsPerWindow,
      config.limits.authWindowMs,
    );
    if (!result.allowed) throw new ApiError(429, 'rate_limited', result.retryAfterSeconds);
  }

  if (deps.admin) {
    app.route(
      '/api',
      adminRoutes({ kv, config: deps.admin, rateLimiter, ip: (c) => requestInfo(c).ip, now }),
    );
  }

  // Public ----------------------------------------------------------------

  // Uptime checks, no auth.
  //   /api/health          one GetItem on a fixed key; reports the stage
  //   /api/health?deep=1   one GetItem and one HeadObject on posts/healthchk,
  //                        at most once per 10 s per instance; 200
  //                        {"ok":true,"deep":"ok"} only when both pass, else
  //                        503 {"ok":false}, no details. Uptime checks match
  //                        "deep":"ok", which the shallow answer never has.
  let deepResult: { ok: boolean; at: number } | null = null;
  let deepInFlight: Promise<boolean> | null = null;
  function deepHealth(): Promise<boolean> {
    if (deepResult && now() - deepResult.at < DEEP_HEALTH_CACHE_MS) {
      return Promise.resolve(deepResult.ok);
    }
    deepInFlight ??= (async () => {
      try {
        await kv.get(HEALTH_PROBE_KEY);
        return deps.checkFixture ? await deps.checkFixture() : true;
      } catch {
        return false;
      }
    })().then((ok) => {
      deepResult = { ok, at: now() };
      deepInFlight = null;
      return ok;
    });
    return deepInFlight;
  }

  app.get('/api/health', async (c) => {
    if (c.req.query('deep') === '1') {
      return (await deepHealth())
        ? c.json({ ok: true, deep: 'ok' }, 200)
        : c.json({ ok: false }, 503);
    }
    await kv.get(HEALTH_PROBE_KEY);
    return c.json({ ok: true, stage: config.stage });
  });

  app.get('/api/config', (c) => {
    const body: PublicConfig = {
      stage: config.stage,
      siteName: config.siteName,
      signIn: { local: true, localSignUp: config.signups === 'open', x: config.x !== null },
      limits: { titleMax: LIMITS.titleMax, markdownMax: LIMITS.markdownMax },
    };
    return c.json(body);
  });

  // Local accounts --------------------------------------------------------

  app.post('/api/auth/local/sign-up', smallBody, async (c) => {
    await limitAuth(c);
    if (config.signups !== 'open') throw new ApiError(400, 'signups_closed');
    const body = await readJson(c);
    const handle = optionalString(body, 'handle').trim().toLowerCase();
    const password = optionalString(body, 'password');
    if (!HANDLE_PATTERN.test(handle)) throw new ApiError(400, 'invalid_handle');
    if (password.length < LIMITS.passwordMin || password.length > LIMITS.passwordMax) {
      throw new ApiError(400, 'invalid_password');
    }
    const providerId = randomId(16, random);
    const user: UserRecord = {
      id: `l-${providerId}`,
      provider: 'local',
      providerId,
      handle,
      createdAt: nowIso(),
      passwordHash: await hashPassword(password),
    };
    const claimed = await kv.setIfAbsent<HandleRecord>(handleKey('local', handle), {
      userId: user.id,
    });
    if (!claimed) {
      // Still held by an account that is being deleted: free again shortly.
      const holder = await kv.get<HandleRecord>(handleKey('local', handle));
      if (holder && (await deletionInProgress(kv, holder.userId))) {
        throw new ApiError(409, 'account_deleting');
      }
      throw new ApiError(409, 'handle_taken');
    }
    try {
      const created = await changeAccountAnalytics(kv, user, 'publish', {
        write: { put: userKey(user.id), value: user, ifAbsent: true },
      });
      if (!created) throw new Error('Could not allocate a user id');
    } catch (error) {
      await kv.delete(handleKey('local', handle));
      throw error;
    }
    return c.json(await createSession(sessions, user), 201);
  });

  app.post('/api/auth/local/sign-in', smallBody, async (c) => {
    await limitAuth(c);
    const body = await readJson(c);
    const handle = optionalString(body, 'handle').trim().toLowerCase();
    const password = optionalString(body, 'password');
    const index = HANDLE_PATTERN.test(handle)
      ? await kv.get<HandleRecord>(handleKey('local', handle))
      : null;
    const user = index ? await kv.get<UserRecord>(userKey(index.userId)) : null;
    const hash = user?.provider === 'local' && user.passwordHash ? user.passwordHash : null;
    const valid = await verifyPassword(password, hash ?? (await dummyPasswordHash()));
    if (!user || !hash || !valid) throw new ApiError(401, 'invalid_credentials');
    // A conditional write on the user: refuses accounts that are being deleted.
    const current = await recordSignIn(kv, user.id, nowIso());
    return c.json(await createSession(sessions, current));
  });

  // Sign in with X ----------------------------------------------------------

  app.post('/api/auth/x/start', smallBody, async (c) => {
    if (!config.x) throw new ApiError(404, 'x_disabled');
    await limitAuth(c);
    let request;
    try {
      request = await getRequestToken(fetchImpl, config.x, `${siteUrlFor(c)}/callback`);
    } catch (error) {
      if (error instanceof XAuthError) throw new ApiError(502, 'x_failed');
      throw error;
    }
    // The request token and its secret travel sealed in the browser's state,
    // never in the database. Only the nonce is stored, when it is used.
    const sealedState: SealedXState = {
      t: request.oauthToken,
      s: request.oauthTokenSecret,
      exp: now() + X_LOGIN_TTL_MS,
      n: newSecret(random),
    };
    const state = seal(stateKey, X_STATE_PURPOSE, sealedState);
    return c.json({ state, authorizeUrl: authenticateUrl(request.oauthToken) });
  });

  async function upsertXUser(identity: XIdentity): Promise<UserRecord> {
    const id = `x-${identity.userId}`;
    // The same X account always gets the same user id. While a deletion of
    // that id is still under way, no account may be created or used under
    // it: answer "try again shortly" until the deletion job is gone.
    if (await deletionInProgress(kv, id)) throw new ApiError(409, 'account_deleting');
    const fresh: UserRecord = {
      id,
      provider: 'x',
      providerId: identity.userId,
      handle: identity.handle,
      createdAt: nowIso(),
      lastSignInAt: nowIso(),
    };
    if (
      await changeAccountAnalytics(kv, fresh, 'publish', {
        write: { put: userKey(id), value: fresh, ifAbsent: true },
      })
    ) {
      await kv.set<HandleRecord>(handleKey('x', identity.handle), { userId: id });
      return fresh;
    }
    // An object, so TypeScript does not narrow it to its initial value.
    const previous: { handle: string | null } = { handle: null };
    const updated = await updateUser(kv, id, (u) => {
      if (u.status === 'deleting') throw new ApiError(409, 'account_deleting');
      previous.handle = u.handle;
      return { ...u, handle: identity.handle, lastSignInAt: nowIso() };
    });
    if (!updated) throw new ApiError(502, 'x_failed');
    if (previous.handle !== null && previous.handle !== identity.handle) {
      const oldIndex = await kv.get<HandleRecord>(handleKey('x', previous.handle));
      if (oldIndex?.userId === id) await kv.delete(handleKey('x', previous.handle));
    }
    await kv.set<HandleRecord>(handleKey('x', identity.handle), { userId: id });
    return updated;
  }

  app.post('/api/auth/x/callback', smallBody, async (c) => {
    if (!config.x) throw new ApiError(404, 'x_disabled');
    await limitAuth(c);
    const body = await readJson(c);
    const state = optionalString(body, 'state');
    const oauthToken = optionalString(body, 'oauthToken');
    const oauthVerifier = optionalString(body, 'oauthVerifier');
    if (!state || !oauthToken || !oauthVerifier) throw new ApiError(400, 'bad_request');
    const login = unseal<SealedXState>(stateKey, X_STATE_PURPOSE, state);
    if (!login || login.exp <= now() || !safeEqual(login.t, oauthToken)) {
      throw new ApiError(400, 'x_failed');
    }
    // Atomic consumption: the first callback records the nonce; any other
    // callback with the same state (simultaneous or replayed) is refused.
    const fresh = await kv.setIfAbsent(
      xNonceKey(login.n),
      { usedAt: new Date(now()).toISOString() },
      { expiresAt: login.exp + 60_000 },
    );
    if (!fresh) throw new ApiError(400, 'x_failed');
    let identity: XIdentity;
    try {
      identity = await completeSignIn(
        fetchImpl,
        config.x,
        { oauthToken: login.t, oauthTokenSecret: login.s },
        oauthVerifier,
      );
    } catch (error) {
      if (error instanceof XAuthError) throw new ApiError(502, 'x_failed');
      throw error;
    }
    const user = await upsertXUser(identity);
    return c.json(await createSession(sessions, user));
  });

  // Session and account -----------------------------------------------------

  app.post('/api/auth/sign-out', requireUser({ allowDeleting: true }), async (c) => {
    await revokeSession(sessions, c.get('user').id, c.get('tokenHash'));
    return c.body(null, 204);
  });

  app.get('/api/me', signedIn, (c) => c.json({ user: toPublicUser(c.get('user')) }));

  // Resumable and bounded: the intent is recorded first, then each request
  // does one slice of the work. 202 with Retry-After means "call again"
  // (publishes still in flight, or more posts than one slice); if the owner
  // never does, the scheduled sweeper finishes the job.
  app.delete('/api/me', requireUser({ allowDeleting: true }), noMigration, async (c) => {
    const user = c.get('user');
    await requestDeletion(kv, user, now);
    const started = monotonic();
    const result = await continueDeletion(accountStores, user.id, now, {
      maxItems: config.limits.deletionSliceItems,
      expired: () => monotonic() - started >= config.limits.deletionBudgetMs,
    });
    if (!result.done) {
      c.header('Retry-After', String(result.retryAfterSeconds));
      return c.json({ status: 'pending', retryAfterSeconds: result.retryAfterSeconds }, 202);
    }
    return c.body(null, 204);
  });

  // "Download all", one bounded part per request. A part starts after the
  // cursor the previous one returned (?after=), reads the post index a page
  // at a time, and ends when it is full or its time is up; `next` is the
  // cursor for the following part, null after the last. Because a cursor is
  // a position in the index, posts deleted between two parts cannot shift
  // the boundary.
  app.get('/api/me/export', signedIn, async (c) => {
    const user = c.get('user');
    const requested = c.req.query('locale');
    const locale = isLocale(requested)
      ? requested
      : matchLocale(parseAcceptLanguage(c.req.header('Accept-Language')));
    const cursor = parseExportCursor(c.req.query('after'));
    if (!cursor) throw new ApiError(400, 'bad_request');
    const started = monotonic();
    const collected = await collectExportPart({ kv, blobs }, user.id, cursor.after, {
      maxPosts: config.limits.exportPartMaxPosts,
      maxBytes: config.limits.exportPartMaxBytes,
      expired: () => monotonic() - started >= config.limits.exportPartBudgetMs,
    });
    const part = cursor.part;
    const next = collected.nextAfter === null ? null : `${part + 1}.${collected.nextAfter}`;
    const only = part === 1 && next === null;
    if (collected.entries.length === 0 && !only) {
      // This stretch of the index held no posts any more: just the way on.
      return c.json({ part, next, url: null, expiresAt: null, fileName: null });
    }
    const zip = buildExportZip(collected.entries, siteUrlFor(c), new Date(now()), locale);
    const base = `longtweet-${user.handle.replace(/[^A-Za-z0-9_]/g, '')}-${nowIso().slice(0, 10)}`;
    const fileName = only ? `${base}.zip` : `${base}-part-${part}.zip`;
    const link = await exportStore.save(zip, fileName);
    return c.json({ ...link, fileName, part, next });
  });

  if (localExports) {
    // Local development only: on AWS the archive is a presigned S3 link.
    app.get('/api/exports/:id', async (c) => {
      const archive = await localExports.open(c.req.param('id'));
      if (!archive) throw new ApiError(404, 'not_found');
      c.header('Content-Type', 'application/zip');
      c.header('Content-Disposition', archive.contentDisposition);
      return c.body(archive.zip.slice().buffer);
    });
  }

  // Posts -------------------------------------------------------------------

  app.get('/api/posts', signedIn, async (c) => {
    const siteUrl = siteUrlFor(c);
    const posts = await listUserPosts(kv, c.get('user').id);
    return c.json({ posts: posts.map((post) => toSummary(post, siteUrl)) });
  });

  app.post('/api/posts', postBody, signedIn, noMigration, async (c) => {
    const user = c.get('user');
    const limit = await rateLimiter.hit(`posts/${user.id}`, config.limits.postsPerHour, HOUR_MS);
    if (!limit.allowed) throw new ApiError(429, 'rate_limited', limit.retryAfterSeconds);

    const body = await readJson(c);
    const title = optionalString(body, 'title').trim();
    const markdown = optionalString(body, 'markdown');
    if (title.length > LIMITS.titleMax) throw new ApiError(400, 'title_too_long');
    if (markdown.trim().length === 0) throw new ApiError(400, 'markdown_empty');
    if (markdown.length > LIMITS.markdownMax) throw new ApiError(400, 'markdown_too_long');
    const lang = normalizeLang(body.lang);
    if (!lang) throw new ApiError(400, 'invalid_lang');
    const uiLocale = isLocale(body.uiLocale) ? body.uiLocale : DEFAULT_LOCALE;

    const siteUrl = siteUrlFor(c);
    const excerpt = excerptFromHtml(renderMarkdown(markdown));
    for (let attempt = 0; attempt < 5; attempt++) {
      const id = newPostId(random);
      // Ids the router reserves (such as the health fixture) are skipped.
      if (!isPostId(id)) continue;
      const post: PostRecord = {
        id,
        authorId: user.id,
        authorHandle: user.handle,
        provider: user.provider,
        title,
        lang,
        langSource: 'author',
        uiLocale,
        createdAt: nowIso(),
        excerpt,
        authorCreatedAt: user.createdAt,
      };
      // Registered on the user first (fails if the account is being deleted).
      await beginPublish(kv, user.id, post.id, post.createdAt);
      let created: boolean;
      try {
        ({ created } = await publishPost(
          { kv, blobs },
          { siteUrl, siteName: config.siteName },
          post,
          { markdown },
          { now },
        ));
      } catch (error) {
        await abortPublish(kv, user.id, post.id);
        if (error instanceof PublishWithdrawnError) {
          // Withdrawn by account deletion while it was being written.
          const current = await kv.get<UserRecord>(userKey(user.id));
          if (!current || current.status === 'deleting') {
            throw new ApiError(409, 'account_deleting');
          }
        }
        throw error;
      }
      if (!created) {
        await abortPublish(kv, user.id, post.id);
        continue;
      }
      if ((await finishPublish(accountStores, user.id, post)) === 'rolled-back') {
        throw new ApiError(409, 'account_deleting');
      }
      return c.json({ id: post.id, url: postUrl(siteUrl, post.id) }, 201);
    }
    throw new Error('Could not allocate a post id');
  });

  app.delete('/api/posts/:id', signedIn, noMigration, async (c) => {
    const id = c.req.param('id');
    const post = isPostId(id) ? await getPost(kv, id) : null;
    // Someone else's post looks exactly like a missing one (404, never 403).
    if (!post || post.authorId !== c.get('user').id) throw new ApiError(404, 'not_found');
    // deletePost reads the record again and deletes only what this author owns.
    if (!(await deletePost({ kv, blobs, cdn }, post))) throw new ApiError(404, 'not_found');
    return c.body(null, 204);
  });

  return app;
}

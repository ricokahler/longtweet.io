import { timingSafeEqual } from 'node:crypto';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { KeyValueStore, KvTransactOp } from '../adapters/types';
import { ApiError } from '../errors';
import { newSecret, sha256Hex } from '../ids';
import type { RateLimiter } from '../rate-limit';
import { readContentStats } from './content';
import type { AdminMetrics } from './metrics';
import {
  ADMIN_KEY,
  MAX_PASSKEYS,
  createAdminSession,
  isSecret,
  resolveAdminSession,
  type AdminSession,
  type Owner,
} from './sessions';

const CHALLENGE_TTL = 5 * 60_000;
const AUDIT_TTL = 90 * 24 * 60 * 60_000;
type Ceremony = 'sign-in' | 'enroll' | 'reauth' | 'add';
interface Challenge {
  kind: Ceremony;
  expected: string;
  generation: string | null;
  sessionKey?: string;
  enrollmentHash?: string;
  userId?: string;
}

export interface AdminConfig {
  origin: string;
  enrollmentToken: () => Promise<string>;
  metrics?: () => Promise<AdminMetrics>;
}

interface AdminDeps {
  kv: KeyValueStore;
  config: AdminConfig;
  rateLimiter: RateLimiter;
  ip: (c: Context) => string;
  now: () => number;
}

type Env = { Variables: { admin: AdminSession } };
const denied = () => new ApiError(401, 'invalid_credentials');
const enrollmentKey = (digest: string) => `admin-enrollment-used/${digest}`;
const challengeKey = (id: string) => `admin-challenges/${sha256Hex(id)}`;

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

async function json(c: Context<Env>) {
  const result = object(await c.req.json<unknown>().catch(() => null));
  if (!result) throw new ApiError(400, 'bad_request');
  return result;
}

function credentialId(value: unknown): string | null {
  const id = object(value)?.id;
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,1400}$/.test(id) ? id : null;
}

export function adminRoutes({ kv, config, rateLimiter, ip, now }: AdminDeps) {
  const app = new Hono<Env>();
  const { origin, hostname: rpID } = new URL(config.origin);
  const webauthn = () => import('./passkeys');

  function audit(kind: Ceremony, success: boolean, credential: string | null) {
    const at = now();
    const time = new Date(at).toISOString();
    return {
      put: `admin-audit/${time}:${newSecret()}`,
      value: { kind, time, credentialId: credential, success },
      expiresAt: at + AUDIT_TTL,
    };
  }

  async function auditFailure(kind: Ceremony, credential: string | null) {
    const event = audit(kind, false, credential);
    await kv.set(event.put, event.value, { expiresAt: event.expiresAt });
  }

  async function saveChallenge(challenge: Challenge) {
    const id = newSecret();
    await kv.set(challengeKey(id), challenge, { expiresAt: now() + CHALLENGE_TTL });
    return id;
  }

  async function consume(id: unknown, kind: Ceremony, session?: AdminSession) {
    if (!isSecret(id)) throw denied();
    const saved = await kv.take<Challenge>(challengeKey(id));
    if (
      !saved ||
      saved.kind !== kind ||
      saved.sessionKey !== session?.key ||
      (session && saved.generation !== session.owner.generation)
    ) {
      throw denied();
    }
    return saved;
  }

  async function limited(c: Context<Env>) {
    const result = await rateLimiter.hit(
      `admin-auth/${sha256Hex(ip(c)).slice(0, 32)}`,
      20,
      10 * 60_000,
    );
    if (!result.allowed) throw new ApiError(429, 'rate_limited', result.retryAfterSeconds);
  }

  async function enrollmentDigest(presented: unknown) {
    if (typeof presented !== 'string' || presented.length < 24 || presented.length > 256)
      throw denied();
    const expected = await config.enrollmentToken();
    const digest = sha256Hex(presented);
    if (!timingSafeEqual(Buffer.from(digest, 'hex'), Buffer.from(sha256Hex(expected), 'hex'))) {
      throw denied();
    }
    return digest;
  }

  async function startAuthentication(kind: 'sign-in' | 'reauth', session?: AdminSession) {
    const owner = session?.owner ?? (await kv.get<Owner>(ADMIN_KEY));
    const options = await (await webauthn()).authenticationOptions(rpID);
    const id = await saveChallenge({
      kind,
      expected: options.challenge,
      generation: owner?.generation ?? null,
      sessionKey: session?.key,
    });
    return { id, options };
  }

  async function checkedAuthentication(
    body: Record<string, unknown>,
    kind: 'sign-in' | 'reauth',
    session?: AdminSession,
  ) {
    const id = credentialId(body.response);
    let knownId: string | null = null;
    try {
      const saved = await consume(body.id, kind, session);
      const { authenticate } = await webauthn();
      for (let attempt = 0; attempt < 8; attempt++) {
        const current = await kv.get<Owner>(ADMIN_KEY);
        if (!current || current.generation !== saved.generation) break;
        const key = current.keys.find((key) => key.id === id);
        if (!key) break;
        knownId = key.id;
        const assertion = body.response as AuthenticationResponseJSON;
        if (assertion.response?.userHandle !== current.generation) break;
        const next = await authenticate(assertion, saved.expected, origin, rpID, key);
        if (next === null) break;
        const updated = {
          ...current,
          keys: current.keys.map((other) => (other === key ? { ...key, counter: next } : other)),
        };
        const written = await kv.transact([
          { put: ADMIN_KEY, value: updated, ifValue: current },
          audit(kind, true, key.id),
        ]);
        if (written.ok) return updated;
      }
      throw denied();
    } catch (error) {
      await auditFailure(kind, knownId);
      throw error;
    }
  }

  async function startRegistration(
    kind: 'enroll' | 'add',
    generation: string | null,
    options: { session?: AdminSession; enrollmentHash?: string },
  ) {
    const { session, enrollmentHash } = options;
    const userId = session?.owner.generation ?? newSecret();
    const registration = await (
      await webauthn()
    ).registrationOptions(rpID, userId, session?.owner.keys ?? []);
    const id = await saveChallenge({
      kind,
      expected: registration.challenge,
      generation,
      sessionKey: session?.key,
      enrollmentHash,
      userId,
    });
    return { id, options: registration };
  }

  async function finishRegistration(
    body: Record<string, unknown>,
    kind: 'enroll' | 'add',
    session?: AdminSession,
  ) {
    const id = credentialId(body.response);
    let registeredId: string | null = null;
    try {
      const saved = await consume(body.id, kind, session);
      if (kind === 'enroll' && (await enrollmentDigest(body.token)) !== saved.enrollmentHash) {
        throw denied();
      }
      const key =
        id &&
        (await (
          await webauthn()
        ).register(body.response as RegistrationResponseJSON, saved.expected, origin, rpID));
      if (!key || !saved.userId) throw denied();
      registeredId = key.id;
      for (let attempt = 0; attempt < 8; attempt++) {
        const current = await kv.get<Owner>(ADMIN_KEY);
        if ((current?.generation ?? null) !== saved.generation) break;
        const keys = kind === 'add' ? (current?.keys ?? []) : [];
        if (keys.length >= MAX_PASSKEYS || keys.some((other) => other.id === key.id)) break;
        const next = { generation: saved.userId, keys: [...keys, key] };
        const ops: KvTransactOp[] = [
          {
            put: ADMIN_KEY,
            value: next,
            ...(current ? { ifValue: current } : { ifAbsent: true }),
          },
        ];
        if (saved.enrollmentHash) {
          ops.push({ put: enrollmentKey(saved.enrollmentHash), value: true, ifAbsent: true });
        }
        ops.push(audit(kind, true, key.id));
        const latest = session && (await kv.get<AdminSession['value']>(session.key));
        if (session && (!latest || latest.expiresAt <= now())) break;
        const written = await kv.transact(
          ops,
          session && latest ? [{ key: session.key, equals: latest }] : [],
        );
        if (written.ok) return next;
        if (written.reason === 'op' && written.index !== 0) break;
      }
      throw denied();
    } catch (error) {
      await auditFailure(kind, registeredId);
      throw error;
    }
  }

  app.use('/admin/*', async (c, next) => {
    const session = await resolveAdminSession(kv, c.req.header('Authorization'), now);
    if (!session) throw new ApiError(401, 'unauthorized');
    c.set('admin', session);
    c.header('X-Admin-Session-Expires-At', String(session.value.expiresAt));
    await next();
  });

  for (const path of ['/admin/*', '/admin-auth/*']) {
    app.use(path, async (c, next) => {
      c.header('X-Robots-Tag', 'noindex, nofollow');
      if (c.req.method === 'POST' && c.req.header('Origin') !== origin) {
        throw new ApiError(400, 'bad_request');
      }
      await next();
    });
    app.use(
      path,
      bodyLimit({
        maxSize: 32 * 1024,
        onError: (c) => c.json({ error: 'payload_too_large' }, 413),
      }),
    );
  }

  app.post('/admin-auth/sign-in/options', async (c) => {
    await limited(c);
    return c.json(await startAuthentication('sign-in'));
  });
  app.post('/admin-auth/sign-in/verify', async (c) => {
    await limited(c);
    const owner = await checkedAuthentication(await json(c), 'sign-in');
    return c.json(await createAdminSession(kv, owner, now()));
  });
  app.post('/admin-auth/enroll/options', async (c) => {
    await limited(c);
    const body = await json(c);
    try {
      const enrollmentHash = await enrollmentDigest(body.token);
      if (await kv.get(enrollmentKey(enrollmentHash))) throw denied();
      const owner = await kv.get<Owner>(ADMIN_KEY);
      return c.json(
        await startRegistration('enroll', owner?.generation ?? null, { enrollmentHash }),
      );
    } catch (error) {
      await auditFailure('enroll', null);
      throw error;
    }
  });
  app.post('/admin-auth/enroll/verify', async (c) => {
    await limited(c);
    await finishRegistration(await json(c), 'enroll');
    return c.json({ ok: true });
  });

  app.get('/admin/session', (c) => {
    const session = c.get('admin');
    return c.json({
      count: session.owner.keys.length,
      limit: MAX_PASSKEYS,
      expiresAt: session.value.expiresAt,
    });
  });
  app.post('/admin/sign-out', async (c) => {
    await kv.delete(c.get('admin').key);
    return c.body(null, 204);
  });
  app.post('/admin/passkeys/options', async (c) => {
    await limited(c);
    return c.json(await startAuthentication('reauth', c.get('admin')));
  });
  app.post('/admin/passkeys/authorize', async (c) => {
    await limited(c);
    const session = c.get('admin');
    const owner = await checkedAuthentication(await json(c), 'reauth', session);
    if (owner.keys.length >= MAX_PASSKEYS) throw new ApiError(409, 'bad_request');
    return c.json(
      await startRegistration('add', owner.generation, { session: { ...session, owner } }),
    );
  });
  app.post('/admin/passkeys/verify', async (c) => {
    await limited(c);
    const owner = await finishRegistration(await json(c), 'add', c.get('admin'));
    return c.json({ count: owner.keys.length });
  });
  app.get('/admin/content', async (c) => c.json(await readContentStats(kv, now())));
  app.get('/admin/traffic/:range', async (c) => {
    const range = c.req.param('range');
    if (range !== '24h' && range !== '7d' && range !== '30d' && range !== '15mo')
      throw new ApiError(400, 'bad_request');
    return c.json((await (await config.metrics?.())?.traffic(range)) ?? null);
  });
  app.get('/admin/cost', async (c) => c.json((await (await config.metrics?.())?.cost()) ?? null));
  app.get('/admin/health', async (c) =>
    c.json((await (await config.metrics?.())?.health()) ?? null),
  );

  return app;
}

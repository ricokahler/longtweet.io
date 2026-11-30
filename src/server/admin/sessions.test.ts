import { expect, it } from 'vitest';
import { createMemoryStorage } from '../adapters/memory';
import { createAdminApp } from './routes';
import { MemoryRateLimiter } from '../rate-limit';
import { sha256Hex } from '../ids';
import { ADMIN_SESSION_COOKIE } from '../../shared/constants';
import {
  ADMIN_KEY,
  createAdminSession,
  renewAdminSession,
  resolveAdminSession,
  type Owner,
} from './sessions';

const HOUR = 60 * 60_000;
const owner: Owner = { generation: 'owner-generation', keys: [] };

it('stores only a token hash, slides for one hour and expires after at most eight', async () => {
  const start = Date.parse('2026-11-01T12:00:00Z');
  let time = start;
  const now = () => time;
  const { kv } = createMemoryStorage(now);
  await kv.set(ADMIN_KEY, owner);
  const first = await createAdminSession(kv, owner, now());
  expect(await kv.list('admin-sessions/')).toEqual([`admin-sessions/${sha256Hex(first.token)}`]);
  let token = first.token;
  for (let halfHour = 1; halfHour < 16; halfHour++) {
    time = start + (halfHour * HOUR) / 2;
    const active = await resolveAdminSession(kv, token, now);
    if (!active) throw new Error('Expected an active admin session');
    const renewed = await renewAdminSession(kv, active, time);
    expect(renewed?.value.expiresAt).toBe(Math.min(time + HOUR, start + 8 * HOUR));
    expect(renewed?.value.id).toBe(first.value.id);
    if (renewed?.token) {
      expect(renewed.token).not.toBe(token);
      expect(await resolveAdminSession(kv, token, now)).toBeNull();
      token = renewed.token;
    }
  }
  time = start + 8 * HOUR;
  expect(await resolveAdminSession(kv, token, now)).toBeNull();

  const second = await createAdminSession(kv, owner, now());
  time += HOUR;
  expect(await resolveAdminSession(kv, second.token, now)).toBeNull();
});

it('refuses sessions from a prior owner enrollment', async () => {
  const { kv } = createMemoryStorage();
  await kv.set(ADMIN_KEY, owner);
  const { token } = await createAdminSession(kv, owner, Date.now());
  await kv.set(ADMIN_KEY, { ...owner, generation: 'after-rotation' });
  expect(await resolveAdminSession(kv, token, Date.now)).toBeNull();
});

it('rotates the HttpOnly cookie once, rejects its old value and checks the request origin', async () => {
  const origin = 'https://longtweet.example';
  let time = Date.parse('2026-11-01T12:00:00Z');
  const now = () => time;
  const storage = createMemoryStorage(now);
  await storage.kv.set(ADMIN_KEY, owner);
  const { token } = await createAdminSession(storage.kv, owner, now());
  const app = createAdminApp({
    kv: storage.kv,
    now,
    ip: () => 'unknown',
    config: {
      origin,
      enrollmentToken: () => Promise.resolve('synthetic-unused-admin-token'),
      readContent: () =>
        import('./content').then(({ readLocalContent }) => readLocalContent(storage.kv, now())),
    },
    rateLimiter: new MemoryRateLimiter(now),
  });
  const cookie = `${ADMIN_SESSION_COOKIE}=${token}`;
  const get = (path: string, sessionCookie?: string) =>
    app.request(origin + path, {
      headers: sessionCookie ? { Cookie: sessionCookie } : {},
    });
  for (const path of ['session', 'content', 'traffic/24h', 'cost', 'health', 'migration']) {
    expect((await get(`/api/admin/${path}`)).status).toBe(401);
  }
  expect((await get('/api/admin/content', cookie)).status).toBe(200);
  const migration = await get('/api/admin/migration', cookie);
  expect(migration.status).toBe(200);
  expect(migration.headers.get('Cache-Control')).toBe('no-store');
  expect(await migration.json()).toEqual([]);
  expect(
    (
      await app.request(origin + '/api/admin/content', {
        headers: { Authorization: `Bearer ${token}` },
      })
    ).status,
  ).toBe(401);
  time += HOUR / 2;
  const renew = (from: string) =>
    app.request(origin + '/api/admin/session/renew', {
      method: 'POST',
      headers: { Cookie: cookie, Origin: from },
    });
  expect((await renew('https://elsewhere.example')).status).toBe(400);
  const results = await Promise.all([renew(origin), renew(origin)]);
  expect(results.map((response) => response.status).sort()).toEqual([200, 401]);
  const accepted = results.find((response) => response.ok);
  expect(await accepted?.text()).not.toContain('token');
  const set = accepted?.headers.get('Set-Cookie') ?? '';
  expect(set).toMatch(/^__Host-longtweet-admin=/);
  expect(set).toMatch(/; Path=\//);
  expect(set).toMatch(/; HttpOnly/);
  expect(set).toMatch(/; Secure/);
  expect(set).toMatch(/; SameSite=Strict/);
  expect(set).not.toMatch(/; Domain=/i);
  const renewedCookie = set.split(';')[0];
  expect((await get('/api/admin/content', cookie)).status).toBe(401);
  expect((await get('/api/admin/content', renewedCookie)).status).toBe(200);
  time += HOUR;
  expect((await get('/api/admin/content', renewedCookie)).status).toBe(401);
});

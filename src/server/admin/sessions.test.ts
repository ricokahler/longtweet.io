import { expect, it } from 'vitest';
import { createMemoryStorage } from '../adapters/memory';
import { createApp } from '../app';
import { noopInvalidator } from '../cdn';
import { DEFAULT_LIMITS } from '../config';
import { MemoryRateLimiter } from '../rate-limit';
import { sha256Hex } from '../ids';
import { ADMIN_KEY, createAdminSession, resolveAdminSession, type Owner } from './sessions';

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
  const authorization = `Bearer ${first.token}`;
  for (let halfHour = 1; halfHour < 16; halfHour++) {
    time = start + (halfHour * HOUR) / 2;
    const active = await resolveAdminSession(kv, authorization, now);
    expect(active?.value.expiresAt).toBe(Math.min(time + HOUR, start + 8 * HOUR));
  }
  time = start + 8 * HOUR;
  expect(await resolveAdminSession(kv, authorization, now)).toBeNull();

  const second = await createAdminSession(kv, owner, now());
  time += HOUR;
  expect(await resolveAdminSession(kv, `Bearer ${second.token}`, now)).toBeNull();
});

it('refuses sessions from a prior owner enrollment', async () => {
  const { kv } = createMemoryStorage();
  await kv.set(ADMIN_KEY, owner);
  const { token } = await createAdminSession(kv, owner, Date.now());
  await kv.set(ADMIN_KEY, { ...owner, generation: 'after-rotation' });
  expect(await resolveAdminSession(kv, `Bearer ${token}`, Date.now)).toBeNull();
});

it('guards private routes with the admin bearer, including when the session expires', async () => {
  const origin = 'https://longtweet.example';
  let time = Date.parse('2026-11-01T12:00:00Z');
  const now = () => time;
  const storage = createMemoryStorage(now);
  await storage.kv.set(ADMIN_KEY, owner);
  const { token } = await createAdminSession(storage.kv, owner, now());
  const app = createApp({
    ...storage,
    now,
    config: {
      stage: 'local',
      siteUrl: origin,
      siteName: 'Long Tweet',
      signups: 'open',
      limits: DEFAULT_LIMITS,
      x: null,
    },
    cdn: noopInvalidator,
    rateLimiter: new MemoryRateLimiter(now),
    admin: { origin, enrollmentToken: () => Promise.resolve('synthetic-unused-admin-token') },
  });
  const get = (path: string, bearer?: string) =>
    app.request(origin + path, {
      headers: bearer ? { Authorization: `Bearer ${bearer}` } : {},
    });
  for (const path of ['session', 'content', 'traffic/24h', 'cost', 'health']) {
    expect((await get(`/api/admin/${path}`)).status).toBe(401);
  }
  expect((await get('/api/admin/content', token)).status).toBe(200);
  time += HOUR;
  expect((await get('/api/admin/content', token)).status).toBe(401);
});

import { describe, expect, it } from 'vitest';
import { requestDeletion } from './accounts';
import { createMemoryStorage } from './adapters/memory';
import { createApp } from './app';
import { DEFAULT_LIMITS, type AppConfig } from './config';
import {
  createMigrationGate,
  MIGRATION_LOCK_CACHE_MS,
  MIGRATION_LOCK_KEY,
  MIGRATION_RETRY_AFTER_SECONDS,
  type MigrationLockRecord,
} from './maintenance';
import { createJsonLogger } from './logger';
import { MemoryRateLimiter } from './rate-limit';
import { runDeletionSweep } from './sweeper';
import type { SessionResponse, UserRecord } from '../shared/types';

const SITE = 'https://longtweet.example';

function setup() {
  let now = Date.parse('2026-11-29T12:00:00Z');
  const clock = { now: () => now, advance: (ms: number) => (now += ms) };
  const storage = createMemoryStorage(clock.now);
  const config: AppConfig = {
    stage: 'test',
    siteName: 'Long Tweet',
    siteUrl: SITE,
    signups: 'open',
    x: null,
    limits: { ...DEFAULT_LIMITS },
  };
  const app = createApp({
    ...storage,
    config,
    rateLimiter: new MemoryRateLimiter(clock.now),
    cdn: { invalidatePosts: () => Promise.resolve() },
    now: clock.now,
  });
  const call = (method: string, path: string, options: { body?: unknown; token?: string } = {}) =>
    app.request(`${SITE}${path}`, {
      method,
      headers: {
        ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
  const signUp = async () => {
    const response = await call('POST', '/api/auth/local/sign-up', {
      body: { handle: 'rico', password: 'a good password' },
    });
    return (await response.json()) as SessionResponse;
  };
  const publish = (token: string) =>
    call('POST', '/api/posts', {
      token,
      body: { title: 'Hello', markdown: 'Some **text**.', lang: 'en', uiLocale: 'en' },
    });
  const lock = (expiresInMs = 15 * 60_000): MigrationLockRecord => ({
    token: 1,
    runId: 'run-test',
    owner: 'migration',
    takenAt: new Date(clock.now()).toISOString(),
    leaseMs: expiresInMs,
  });
  const takeLock = (expiresInMs?: number) =>
    storage.kv.set(MIGRATION_LOCK_KEY, lock(expiresInMs), {
      expiresAt: clock.now() + (expiresInMs ?? 15 * 60_000),
    });
  return { storage, clock, call, signUp, publish, takeLock };
}

describe('migration lock', () => {
  it('makes the write routes answer 503 with Retry-After, and leaves the rest open', async () => {
    const t = setup();
    const { token } = await t.signUp();
    const first = await t.publish(token);
    expect(first.status).toBe(201);
    const { id } = (await first.json()) as { id: string };

    await t.takeLock();
    t.clock.advance(MIGRATION_LOCK_CACHE_MS);

    for (const response of [
      await t.publish(token),
      await t.call('DELETE', `/api/posts/${id}`, { token }),
      await t.call('DELETE', '/api/me', { token }),
    ]) {
      expect(response.status).toBe(503);
      expect(response.headers.get('Retry-After')).toBe(String(MIGRATION_RETRY_AFTER_SECONDS));
      expect(await response.json()).toEqual({ error: 'maintenance' });
    }
    // Nothing was deleted, and reading, exporting and signing in still work.
    expect(await t.storage.kv.get(`posts/${id}`)).not.toBeNull();
    expect((await t.call('GET', '/api/posts', { token })).status).toBe(200);
    expect((await t.call('GET', '/api/me/export', { token })).status).toBe(200);
    const signIn = await t.call('POST', '/api/auth/local/sign-in', {
      body: { handle: 'rico', password: 'a good password' },
    });
    expect(signIn.status).toBe(200);
    // Someone who is not signed in still gets 401, not 503.
    expect((await t.call('POST', '/api/posts', { body: {} })).status).toBe(401);
  });

  it('lets writes through again once the lock is released', async () => {
    const t = setup();
    const { token } = await t.signUp();
    await t.takeLock();
    expect((await t.publish(token)).status).toBe(503);
    await t.storage.kv.delete(MIGRATION_LOCK_KEY);
    // The instance may keep refusing for one cache window.
    expect((await t.publish(token)).status).toBe(503);
    t.clock.advance(MIGRATION_LOCK_CACHE_MS);
    expect((await t.publish(token)).status).toBe(201);
  });

  it('ignores a lock that has expired (a migration that crashed)', async () => {
    const t = setup();
    const { token } = await t.signUp();
    await t.takeLock(60_000);
    expect((await t.publish(token)).status).toBe(503);
    t.clock.advance(60_000);
    expect((await t.publish(token)).status).toBe(201);
  });

  it('looks the lock up at most once per cache window, so a new lock is seen within it', async () => {
    const t = setup();
    let reads = 0;
    const kv = {
      get: <T>(key: string) => {
        if (key === MIGRATION_LOCK_KEY) reads++;
        return t.storage.kv.get<T>(key);
      },
    };
    const gate = createMigrationGate(kv, t.clock.now);
    expect(await gate()).toBe(false);
    await t.takeLock();
    expect(await gate()).toBe(false);
    expect(reads).toBe(1);
    t.clock.advance(MIGRATION_LOCK_CACHE_MS - 1);
    expect(await gate()).toBe(false);
    t.clock.advance(1);
    expect(await gate()).toBe(true);
    expect(reads).toBe(2);
  });

  it('makes the deletion sweeper stand down, and leaves its jobs for the next sweep', async () => {
    const t = setup();
    const user: UserRecord = {
      id: 'l-rico',
      provider: 'local',
      providerId: 'l-rico',
      handle: 'rico',
      createdAt: new Date(t.clock.now()).toISOString(),
    };
    await t.storage.kv.set(`users/${user.id}`, user);
    await requestDeletion(t.storage.kv, user, t.clock.now);
    const jobsBefore = await t.storage.kv.list('deletions/');
    expect(jobsBefore.length).toBe(1);
    const stores = { ...t.storage, cdn: { invalidatePosts: () => Promise.resolve() } };
    const lines: Record<string, unknown>[] = [];
    const logger = createJsonLogger({ stage: 'test' }, (line) =>
      lines.push(JSON.parse(line) as Record<string, unknown>),
    );

    await t.takeLock();
    const skipped = await runDeletionSweep(stores, logger, 'test', t.clock.now);
    expect(skipped).toMatchObject({ finished: 0, pending: 0, failed: 0, stoodDown: true });
    expect(skipped.deferred).toBe(1);
    expect(lines.at(-1)).toMatchObject({ msg: 'sweep', skipped: 'migration' });
    expect(await t.storage.kv.list('deletions/')).toEqual(jobsBefore);
    expect(await t.storage.kv.get(`users/${user.id}`)).not.toBeNull();

    await t.storage.kv.delete(MIGRATION_LOCK_KEY);
    const ran = await runDeletionSweep(stores, logger, 'test', t.clock.now);
    expect(ran.finished).toBe(1);
    expect(lines.at(-1)).not.toHaveProperty('skipped');
    expect(await t.storage.kv.get(`users/${user.id}`)).toBeNull();
  });
});

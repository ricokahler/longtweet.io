import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'vitest';
import { createMemoryStorage } from '../../../src/server/adapters';
import { createApp } from '../../../src/server/app';
import { DEFAULT_LIMITS, type AppConfig } from '../../../src/server/config';
import {
  MIGRATION_LOCK_CACHE_MS,
  MIGRATION_LOCK_KEY,
  MIGRATION_LOCK_SKEW_MS,
  MIGRATION_MAINTENANCE_KEY,
} from '../../../src/server/maintenance';
import { MemoryRateLimiter } from '../../../src/server/rate-limit';
import type { SessionResponse } from '../../../src/shared/types';
import { LockLost, RunJournal } from '../load/journal';
import { LOCK_LEASE_MS, MigrationLock } from '../load/lock';
import { AdapterMigrationStore, type BlobWriteOptions } from '../load/store';
import { formatReport, runMigration } from '../run';
import { LocalSnapshot } from '../snapshot/store';
import { legacyBucketSnapshot, tempDir } from './helpers';

const SITE = 'https://longtweet.example';

/** The real app and a migration run, on the same storage. */
function setup() {
  let now = Date.parse('2026-12-01T00:00:00Z');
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
  const call = (method: string, url: string, options: { body?: unknown; token?: string } = {}) =>
    app.request(`${SITE}${url}`, {
      method,
      headers: {
        ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
  const publish = (token: string) =>
    call('POST', '/api/posts', {
      token,
      body: { title: 'Hello', markdown: 'Some **text**.', lang: 'en', uiLocale: 'en' },
    });
  return { storage, clock, call, publish };
}

describe('the app and a migration run on the same stack', () => {
  it('blocks an author delete during persistent maintenance without a worker or Aurora', async () => {
    const t = setup();
    const signUp = await t.call('POST', '/api/auth/local/sign-up', {
      body: { handle: 'rico', password: 'a good password' },
    });
    const { token } = (await signUp.json()) as SessionResponse;
    const published = await t.publish(token);
    assert.equal(published.status, 201);
    const { id } = (await published.json()) as { id: string };
    await t.storage.kv.set(MIGRATION_MAINTENANCE_KEY, { enabled: true });
    t.clock.advance(MIGRATION_LOCK_CACHE_MS);
    assert.equal(await t.storage.kv.get(MIGRATION_LOCK_KEY), null);
    assert.equal((await t.call('DELETE', `/api/posts/${id}`, { token })).status, 503);
    assert.equal((await t.publish(token)).status, 503);
    assert.ok(await t.storage.kv.get(`posts/${id}`));
    assert.equal((await t.call('GET', '/api/posts', { token })).status, 200);
    await t.storage.kv.delete(MIGRATION_MAINTENANCE_KEY);
    t.clock.advance(MIGRATION_LOCK_CACHE_MS);
    assert.equal((await t.call('DELETE', `/api/posts/${id}`, { token })).status, 204);
  });
  it('the app refuses to publish or delete while the run holds the lock, and works again after', async () => {
    const snap = await legacyBucketSnapshot();
    const t = setup();
    const signUp = await t.call('POST', '/api/auth/local/sign-up', {
      body: { handle: 'rico', password: 'a good password' },
    });
    const { token } = (await signUp.json()) as SessionResponse;
    const first = await t.publish(token);
    assert.equal(first.status, 201);
    const { id } = (await first.json()) as { id: string };

    // What the app answers while the migration is in the middle of its writes.
    const during: number[] = [];
    class Probing extends AdapterMigrationStore {
      #asked = false;
      override async blobCreate(key: string, body: Uint8Array, options: BlobWriteOptions) {
        if (!this.#asked && key.startsWith('posts/')) {
          this.#asked = true;
          during.push((await t.publish(token)).status);
          during.push((await t.call('DELETE', `/api/posts/${id}`, { token })).status);
          during.push((await t.call('GET', '/api/posts', { token })).status);
        }
        return super.blobCreate(key, body, options);
      }
    }
    const store = new Probing('memory', t.storage);
    const lock = await MigrationLock.acquire(store, {
      runId: 'run-test',
      owner: 'migration',
      now: t.clock.now,
      settleMs: MIGRATION_LOCK_CACHE_MS,
      // The settle wait: by its end every app instance has looked again.
      sleep: (ms) => {
        t.clock.advance(ms);
        return Promise.resolve();
      },
    });
    const journal = await RunJournal.create(path.join(await tempDir('run'), 'r'), {
      runId: 'run-test',
      startedAt: new Date(t.clock.now()).toISOString(),
      snapshot: { location: snap },
      target: 'memory',
      targetSpec: { kind: 'folder', dir: 'memory' },
    });
    let report;
    try {
      ({ report } = await runMigration({
        reader: new LocalSnapshot(snap),
        target: store,
        targetDescription: 'memory',
        journal,
        lock,
      }));
    } finally {
      await journal.close();
      await lock.release();
    }
    assert.equal(report.ok, true, formatReport(report));
    assert.deepEqual(during, [503, 503, 200], 'publish and delete stood down; reading stayed open');
    assert.ok(await t.storage.kv.get(`posts/${id}`), "the app's own post is untouched");

    assert.equal(await t.storage.kv.get(MIGRATION_LOCK_KEY), null, 'the lock is released');
    t.clock.advance(MIGRATION_LOCK_CACHE_MS);
    assert.equal((await t.publish(token)).status, 201);
    assert.equal((await t.call('DELETE', `/api/posts/${id}`, { token })).status, 204);
  });

  it('keeps the gate closed until the lease ends plus the skew margin, even when the runner clock is behind', async () => {
    const t = setup();
    const signUp = await t.call('POST', '/api/auth/local/sign-up', {
      body: { handle: 'rico', password: 'a good password' },
    });
    const { token } = (await signUp.json()) as SessionResponse;
    // The runner's clock is 90 s behind the app's.
    const behind = 90_000;
    const runnerClock = () => t.clock.now() - behind;
    let mono = 0;
    const store = new AdapterMigrationStore('memory', t.storage);
    const lock = await MigrationLock.acquire(store, {
      runId: 'run-test',
      owner: 'migration',
      now: runnerClock,
      monotonic: () => mono,
      settleMs: 0,
      heartbeatMs: 3_600_000,
    });
    const step = (ms: number) => {
      t.clock.advance(ms);
      mono += ms;
    };
    // The runner dies quietly. Half a lease later it would have stopped itself.
    step(LOCK_LEASE_MS / 2 + 1);
    assert.throws(() => lock.assertHeld(), LockLost);
    assert.equal((await t.publish(token)).status, 503);
    // The app keeps the gate closed until the runner's lease ends, plus the
    // margin, minus how far behind the runner's clock was.
    const until = LOCK_LEASE_MS + MIGRATION_LOCK_SKEW_MS - behind;
    step(until - (LOCK_LEASE_MS / 2 + 1) - MIGRATION_LOCK_CACHE_MS - 1);
    assert.equal((await t.publish(token)).status, 503, 'still closed just before');
    step(MIGRATION_LOCK_CACHE_MS + 2);
    assert.equal((await t.publish(token)).status, 201, 'open once the stored expiry has passed');
  });
});

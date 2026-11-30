import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { afterEach, describe, expect, it } from 'vitest';
import { createMemoryStorage } from './adapters/memory';
import type { BlobStore } from './adapters/types';
import { createApp } from './app';
import { noopInvalidator } from './cdn';
import { DEFAULT_LIMITS } from './config';
import { createShutdown, Drain, trackFetch } from './lifecycle';
import { MemoryRateLimiter } from './rate-limit';
import { claimServerPid, readServerPid } from './server-pid';
import type { SessionResponse } from '../shared/types';

const dirs: string[] = [];
const servers: Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function dataDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'longtweet-lifecycle-'));
  dirs.push(dir);
  return dir;
}

const tick = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

/** The local server's API wiring, over HTTP, with page writes that wait to be let through. */
async function apiServer() {
  const storage = createMemoryStorage();
  let release: () => void = () => undefined;
  let reached: () => void = () => undefined;
  const atPage = new Promise<void>((resolve) => (reached = resolve));
  const pageMayGo = new Promise<void>((resolve) => (release = resolve));
  const blobs: BlobStore = Object.create(storage.blobs) as BlobStore;
  blobs.put = async (key, body, options) => {
    if (key.startsWith('posts/')) {
      reached();
      await pageMayGo;
    }
    await storage.blobs.put(key, body, options);
  };
  const app = createApp({
    kv: storage.kv,
    blobs,
    config: {
      stage: 'local',
      siteName: 'Long Tweet',
      siteUrl: 'http://localhost',
      signups: 'open',
      x: null,
      limits: { ...DEFAULT_LIMITS },
    },
    rateLimiter: new MemoryRateLimiter(),
    cdn: noopInvalidator,
  });
  const drain = new Drain();
  const listener = getRequestListener(trackFetch(app.fetch, drain));
  const server = createServer((req, res) => void listener(req, res));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const post = (url: string, body: unknown, token?: string) =>
    fetch(`http://127.0.0.1:${port}${url}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    });
  return { storage, drain, server, port, post, atPage, releasePage: () => release() };
}

describe('counting work in flight', () => {
  it('counts a request until the app is done with it, even after its client disconnected', async () => {
    const { storage, drain, port, post, atPage, releasePage } = await apiServer();
    const signUp = (await (
      await post('/api/auth/local/sign-up', { handle: 'rico', password: 'a long password' })
    ).json()) as SessionResponse;
    expect(drain.active).toBe(0);

    // A publish, from a client that hangs up while the server is writing.
    const body = JSON.stringify({ title: 'T', markdown: 'Body', lang: 'en', uiLocale: 'en' });
    const client = request({
      host: '127.0.0.1',
      port,
      path: '/api/posts',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        Authorization: `Bearer ${signUp.token}`,
      },
    });
    client.on('error', () => undefined);
    client.end(body);
    await atPage;
    client.destroy();
    await tick();
    // The socket is gone, the write is not done: still in flight.
    expect(drain.active).toBe(1);

    const dir = dataDir();
    const releaseLock = await claimServerPid(dir, port);
    const events: string[] = [];
    const shutdown = createShutdown({
      stopNewWork: () => {
        events.push('stop');
      },
      drain,
      release: () => {
        events.push('release');
        releaseLock();
      },
      exit: (code) => events.push(`exit ${code}`),
    });
    const stopping = shutdown();
    await tick();
    expect(events).toEqual(['stop']);
    expect(readServerPid(dir)?.pid).toBe(process.pid);

    releasePage();
    await stopping;
    expect(events).toEqual(['stop', 'release', 'exit 0']);
    expect(readServerPid(dir)).toBeNull();
    // The write finished before the lock went.
    expect(await storage.kv.list('user-posts/' + signUp.user.id + '/')).toHaveLength(1);
    expect(storage.blobs.keys().filter((key) => key.startsWith('posts/'))).toHaveLength(1);
  });

  it('counts requests that fail as finished too', async () => {
    const drain = new Drain();
    const failing = trackFetch(() => Promise.reject(new Error('boom')), drain);
    await expect(failing()).rejects.toThrow('boom');
    expect(drain.active).toBe(0);
    const throwing = trackFetch(() => {
      throw new Error('sync boom');
    }, drain);
    await expect(throwing()).rejects.toThrow('sync boom');
    expect(drain.active).toBe(0);
  });
});

describe('shutdown', () => {
  it('stops new work, waits for work in flight, and releases the lock last', async () => {
    const dir = dataDir();
    const release = await claimServerPid(dir, 3000);
    const drain = new Drain();
    const events: string[] = [];
    let finishRequest: () => void = () => undefined;
    void drain.track(() => new Promise<void>((resolve) => (finishRequest = resolve)));
    let finishSweep: () => void = () => undefined;
    void drain.track(() => new Promise<void>((resolve) => (finishSweep = resolve)));
    const shutdown = createShutdown({
      stopNewWork: () => {
        events.push('stop new work');
      },
      drain,
      closeRest: () => {
        events.push('close the rest');
      },
      release: () => {
        events.push('release');
        release();
      },
      exit: (code) => events.push(`exit ${code}`),
    });
    const stopping = shutdown();
    await tick();
    expect(events).toEqual(['stop new work']);
    expect(readServerPid(dir)?.pid).toBe(process.pid);
    finishRequest();
    await tick();
    expect(events).toEqual(['stop new work']);
    finishSweep();
    await stopping;
    expect(events).toEqual(['stop new work', 'close the rest', 'release', 'exit 0']);
    expect(readServerPid(dir)).toBeNull();
  });

  it('gives up after its timeout: logs, exits with 1, and leaves the lock to the exit handler', async () => {
    const dir = dataDir();
    const release = await claimServerPid(dir, 3000);
    const drain = new Drain();
    void drain.track(() => new Promise<void>(() => undefined));
    const events: string[] = [];
    const shutdown = createShutdown({
      stopNewWork: () => undefined,
      drain,
      release: () => events.push('release'),
      // Like process.exit: the exit handler releases the lock.
      exit: (code) => {
        events.push(`exit ${code}`);
        release();
      },
      drainTimeoutMs: 50,
      log: (message) => events.push(message),
    });
    await shutdown();
    expect(events).toEqual([
      'Waiting for 1 request(s) or job(s) to finish...',
      'Gave up waiting after 50 ms: 1 request(s) or job(s) still running; exiting.',
      'exit 1',
    ]);
    expect(readServerPid(dir)).toBeNull();
  });

  it('a second signal while draining exits at once with 1', async () => {
    const drain = new Drain();
    void drain.track(() => new Promise<void>(() => undefined));
    const exits: number[] = [];
    const shutdown = createShutdown({
      stopNewWork: () => undefined,
      drain,
      release: () => undefined,
      exit: (code) => exits.push(code),
      drainTimeoutMs: 60_000,
    });
    void shutdown();
    await tick(10);
    await shutdown();
    expect(exits).toEqual([1]);
  });

  it('releases the lock even if closing the rest fails', async () => {
    const dir = dataDir();
    const release = await claimServerPid(dir, 3000);
    const shutdown = createShutdown({
      stopNewWork: () => undefined,
      drain: new Drain(),
      closeRest: () => Promise.reject(new Error('vite would not close')),
      release,
      exit: () => undefined,
    });
    await expect(shutdown()).rejects.toThrow('vite would not close');
    expect(readServerPid(dir)).toBeNull();
  });
});

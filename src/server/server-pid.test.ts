import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createShutdown, Drain } from './lifecycle';
import { claimServerPid, DataDirInUseError, readServerPid, SERVER_PID_FILE } from './server-pid';

const dirs: string[] = [];
function dataDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'longtweet-pid-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** The pid of a process that has already exited. */
function deadPid(): number {
  const child = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))']);
  return Number(child.stdout.toString());
}

const MODULE = fileURLToPath(new URL('./server-pid.ts', import.meta.url));

/**
 * Starts a separate Node process that claims the lock, says "held" or
 * "refused", and (when it holds it) keeps it for a moment before releasing.
 */
function claimInChild(dir: string, port: number, startAt: number): Promise<string> {
  // Both children claim at the same moment, whatever their start-up time.
  const script = `
    import { claimServerPid } from ${JSON.stringify(MODULE)};
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, ${startAt} - Date.now())));
    try {
      const release = await claimServerPid(${JSON.stringify(dir)}, ${port}, { warn: () => {} });
      process.stdout.write('held');
      await new Promise((resolve) => setTimeout(resolve, 700));
      release();
    } catch (error) {
      process.stdout.write(error.name === 'DataDirInUseError' ? 'refused' : 'error ' + error.message);
    }`;
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', script],
      {
        stdio: ['ignore', 'pipe', 'inherit'],
      },
    );
    let out = '';
    child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
    child.on('error', reject);
    child.on('exit', () => resolve(out));
  });
}

describe('.server.pid', () => {
  it('writes pid, port and start time, and removes the file on release', async () => {
    const dir = dataDir();
    const release = await claimServerPid(dir, 3000, {
      now: () => new Date('2026-11-29T12:00:00Z'),
    });
    const file = path.join(dir, SERVER_PID_FILE);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      pid: process.pid,
      port: 3000,
      startedAt: '2026-11-29T12:00:00.000Z',
    });
    // No private claim files are left behind.
    expect(readdirSync(dir)).toEqual([SERVER_PID_FILE]);
    release();
    expect(existsSync(file)).toBe(false);
    release();
  });

  it('refuses a data directory that a live server is using', async () => {
    const dir = dataDir();
    // The parent of this test process is certainly alive.
    await claimServerPid(dir, 4000, { pid: process.ppid });
    await expect(claimServerPid(dir, 3000)).rejects.toThrow(DataDirInUseError);
    expect(readServerPid(dir)).toMatchObject({ pid: process.ppid, port: 4000 });
  });

  it('of two claims started together, exactly one holds the lock', async () => {
    for (let round = 0; round < 10; round++) {
      const dir = dataDir();
      const results = await Promise.allSettled([
        claimServerPid(dir, 3000, { pid: process.pid }),
        claimServerPid(dir, 4000, { pid: process.ppid }),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const refused = results.find((r) => r.status === 'rejected');
      expect((refused as PromiseRejectedResult).reason).toBeInstanceOf(DataDirInUseError);
    }
  });

  it('of two processes starting at once, exactly one holds the lock', async () => {
    const dir = dataDir();
    const startAt = Date.now() + 2500;
    const outcomes = await Promise.all([
      claimInChild(dir, 3000, startAt),
      claimInChild(dir, 4000, startAt),
    ]);
    expect(outcomes.sort()).toEqual(['held', 'refused']);
    // The holder released it when it finished.
    expect(existsSync(path.join(dir, SERVER_PID_FILE))).toBe(false);
  }, 30_000);

  it('of two processes finding the same stale lock, exactly one takes it over', async () => {
    const dir = dataDir();
    writeFileSync(
      path.join(dir, SERVER_PID_FILE),
      JSON.stringify({ pid: deadPid(), port: 4000, startedAt: 'x' }),
    );
    const startAt = Date.now() + 2500;
    const outcomes = await Promise.all([
      claimInChild(dir, 3000, startAt),
      claimInChild(dir, 3001, startAt),
    ]);
    expect(outcomes.sort()).toEqual(['held', 'refused']);
  }, 30_000);

  it('takes over a stale lock whose process is gone, with a warning', async () => {
    const dir = dataDir();
    const pid = deadPid();
    writeFileSync(
      path.join(dir, SERVER_PID_FILE),
      JSON.stringify({ pid, port: 4000, startedAt: 'x' }),
    );
    const warnings: string[] = [];
    await claimServerPid(dir, 3000, { warn: (message) => warnings.push(message) });
    expect(readServerPid(dir)).toMatchObject({ pid: process.pid, port: 3000 });
    expect(warnings).toEqual([expect.stringContaining(`pid ${pid} is not running`)]);
  });

  it('never removes a lock that names another process', async () => {
    const dir = dataDir();
    const release = await claimServerPid(dir, 3000);
    writeFileSync(
      path.join(dir, SERVER_PID_FILE),
      JSON.stringify({ pid: process.ppid, port: 4000, startedAt: 'x' }),
    );
    release();
    expect(readServerPid(dir)).toMatchObject({ pid: process.ppid });
  });
});

describe('shutdown', () => {
  it('stops new work, waits for work in flight, and releases the lock last', async () => {
    const dir = dataDir();
    const release = await claimServerPid(dir, 3000);
    const drain = new Drain();
    const events: string[] = [];
    let finishRequest: () => void = () => undefined;
    void drain.track(new Promise<void>((resolve) => (finishRequest = resolve)));
    let finishSweep: () => void = () => undefined;
    void drain.track(new Promise<void>((resolve) => (finishSweep = resolve)));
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
    await new Promise((resolve) => setTimeout(resolve, 30));
    // Work is still in flight: the lock is held.
    expect(events).toEqual(['stop new work']);
    expect(readServerPid(dir)?.pid).toBe(process.pid);
    finishRequest();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(events).toEqual(['stop new work']);
    expect(readServerPid(dir)?.pid).toBe(process.pid);
    finishSweep();
    await stopping;
    expect(events).toEqual(['stop new work', 'close the rest', 'release', 'exit 0']);
    expect(readServerPid(dir)).toBeNull();
  });

  it('a second signal while draining stops at once, still releasing the lock', async () => {
    const dir = dataDir();
    const release = await claimServerPid(dir, 3000);
    const drain = new Drain();
    void drain.track(new Promise<void>(() => undefined));
    const exits: number[] = [];
    const shutdown = createShutdown({
      stopNewWork: () => undefined,
      drain,
      release,
      exit: (code) => exits.push(code),
    });
    void shutdown();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(readServerPid(dir)?.pid).toBe(process.pid);
    await shutdown();
    expect(exits).toEqual([1]);
    expect(readServerPid(dir)).toBeNull();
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

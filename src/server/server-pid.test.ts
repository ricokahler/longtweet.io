import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  promises as fs,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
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

/** Starts a claimant that holds the lock until the parent closes its stdin. */
function claimInChild(dir: string, port: number, stop?: 'read' | 'unlink' | 'crash') {
  const script = `
    import { claimServerPid } from ${JSON.stringify(MODULE)};
    import { promises as fs } from 'node:fs';
    import { createInterface } from 'node:readline';
    const input = createInterface({ input: process.stdin });
    const instructions = input[Symbol.asyncIterator]();
    const lock = ${JSON.stringify(path.join(dir, SERVER_PID_FILE))};
    const stop = ${JSON.stringify(stop ?? null)};
    if (stop === 'read') {
      const open = fs.open.bind(fs);
      let observed = false;
      fs.open = async (file, ...args) => {
        const handle = await open(file, ...args);
        if (file === lock && !observed) {
          observed = true;
          const read = handle.readFile.bind(handle);
          handle.readFile = async (...args) => {
            const raw = await read(...args);
            console.log('read ' + JSON.stringify(raw));
            await instructions.next();
            return raw;
          };
        }
        return handle;
      };
    }
    if (stop === 'unlink' || stop === 'crash') {
      const unlink = fs.unlink.bind(fs);
      fs.unlink = async (file) => {
        if (file === lock) {
          if (stop === 'crash') process.exit(73);
          console.log('before unlink');
          await instructions.next();
        }
        return unlink(file);
      };
    }
    try {
      const release = await claimServerPid(${JSON.stringify(dir)}, ${port}, { warn: () => {} });
      console.log('held');
      await instructions.next();
      release();
    } catch (error) {
      console.log(error.name === 'DataDirInUseError' ? 'refused' : 'error ' + error.message);
    } finally {
      input.close();
      process.stdin.pause();
    }`;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    stdio: ['pipe', 'pipe', 'inherit'],
    timeout: 25_000,
  });
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  const output = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  return {
    pid: child.pid,
    closed,
    async next() {
      const line = await output.next();
      if (line.done)
        throw new Error(`Claimant exited without an outcome (${(await closed) ?? 'no exit code'})`);
      return line.value;
    },
    resume: () => child.stdin.write('continue\n'),
    release: () => child.stdin.end(),
  };
}

async function releaseClaims(...children: ReturnType<typeof claimInChild>[]) {
  for (const child of children) child.release();
  await Promise.all(children.map(({ closed }) => closed));
}

async function competingClaims(dir: string, ports: number[]): Promise<string[]> {
  const children = ports.map((port) => claimInChild(dir, port));
  try {
    return await Promise.all(children.map((child) => child.next()));
  } finally {
    // A winner stays live and holds the file until both attempts report.
    await releaseClaims(...children);
  }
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
    const outcomes = await competingClaims(dir, [3000, 4000]);
    expect(outcomes.sort()).toEqual(['held', 'refused']);
    // The holder released it when it finished.
    expect(existsSync(path.join(dir, SERVER_PID_FILE))).toBe(false);
  }, 30_000);

  it('of two processes finding the same stale lock, exactly one takes it over', async () => {
    const dir = dataDir();
    const lock = path.join(dir, SERVER_PID_FILE);
    const stale = JSON.stringify({ pid: deadPid(), port: 4000, startedAt: 'x' });
    writeFileSync(lock, stale);
    const a = claimInChild(dir, 3000, 'read');
    const b = claimInChild(dir, 3001, 'read');
    try {
      const observed = `read ${JSON.stringify(stale)}`;
      expect(await Promise.all([a.next(), b.next()])).toEqual([observed, observed]);
      b.resume();
      expect(await b.next()).toBe('held');
      const winner = readFileSync(lock, 'utf8');
      a.resume();
      expect(await a.next()).toBe('refused');
      expect(readServerPid(dir)).toMatchObject({ pid: b.pid, port: 3001 });
      expect(readFileSync(lock, 'utf8')).toBe(winner);
    } finally {
      await releaseClaims(a, b);
    }
  }, 30_000);

  it('keeps an old mutex while its paused owner is still alive', async () => {
    const dir = dataDir();
    const stale = { pid: deadPid(), port: 4000, startedAt: 'x' };
    writeFileSync(path.join(dir, SERVER_PID_FILE), JSON.stringify(stale));
    const paused = claimInChild(dir, 3000, 'unlink');
    try {
      expect(await paused.next()).toBe('before unlink');
      const mutexes = readdirSync(dir).filter((name) =>
        name.startsWith(`${SERVER_PID_FILE}.takeover-`),
      );
      expect(mutexes).toHaveLength(1);
      for (const name of mutexes) utimesSync(path.join(dir, name), 0, 0);
      await expect(claimServerPid(dir, 3001, { warn: () => {} })).rejects.toThrow(
        DataDirInUseError,
      );
      expect(readServerPid(dir)).toEqual(stale);
      paused.resume();
      expect(await paused.next()).toBe('held');
      expect(readServerPid(dir)).toMatchObject({ pid: paused.pid, port: 3000 });
    } finally {
      await releaseClaims(paused);
    }
  });

  it('restarts immediately after the takeover owner crashes before unlinking', async () => {
    const dir = dataDir();
    const stale = { pid: deadPid(), port: 4000, startedAt: 'x' };
    writeFileSync(path.join(dir, SERVER_PID_FILE), JSON.stringify(stale));
    const crashed = claimInChild(dir, 3000, 'crash');
    try {
      expect(await crashed.closed).toBe(73);
      expect(readServerPid(dir)).toEqual(stale);
      const mutexes = readdirSync(dir).filter((name) =>
        name.startsWith(`${SERVER_PID_FILE}.takeover-`),
      );
      expect(mutexes).toHaveLength(1);
      for (const name of mutexes)
        expect(JSON.parse(readFileSync(path.join(dir, name), 'utf8'))).toMatchObject({
          pid: crashed.pid,
          port: 3000,
        });
      const release = await claimServerPid(dir, 3001, { warn: () => {} });
      try {
        expect(readServerPid(dir)).toMatchObject({ pid: process.pid, port: 3001 });
        expect(
          readdirSync(dir).filter((name) => name.startsWith(`${SERVER_PID_FILE}.takeover-`)),
        ).toEqual([]);
      } finally {
        release();
      }
    } finally {
      await releaseClaims(crashed);
    }
  });

  it('refuses a stale takeover if another starter claims the directory during the replacement', async () => {
    const dir = dataDir();
    const lock = path.join(dir, SERVER_PID_FILE);
    writeFileSync(lock, JSON.stringify({ pid: deadPid(), port: 4000, startedAt: 'x' }));
    const link = fs.link.bind(fs);
    const takeoverClaim = `${lock}.${process.pid}.`;
    let takeoverLinks = 0;
    let release: (() => void) | undefined;
    const mockLink = vi.spyOn(fs, 'link').mockImplementation(async (source, destination) => {
      if (
        destination === lock &&
        typeof source === 'string' &&
        source.startsWith(takeoverClaim) &&
        ++takeoverLinks === 2
      ) {
        // The stale file has been removed. Let a different live process's
        // claim reach the real filesystem before the takeover links its file.
        expect(existsSync(lock)).toBe(false);
        release = await claimServerPid(dir, 3001, { pid: process.ppid });
      }
      await link(source, destination);
    });
    try {
      await expect(claimServerPid(dir, 3000, { warn: () => {} })).rejects.toThrow(
        DataDirInUseError,
      );
      expect(readServerPid(dir)).toMatchObject({ pid: process.ppid, port: 3001 });
      expect(readdirSync(dir)).toEqual([SERVER_PID_FILE]);
    } finally {
      mockLink.mockRestore();
      release?.();
    }
  });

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

import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  promises as fs,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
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
function claimInChild(dir: string, port: number) {
  const script = `
    import { claimServerPid } from ${JSON.stringify(MODULE)};
    try {
      const release = await claimServerPid(${JSON.stringify(dir)}, ${port}, { warn: () => {} });
      console.log('held');
      await new Promise((resolve) => process.stdin.once('end', resolve).resume());
      release();
    } catch (error) {
      console.log(error.name === 'DataDirInUseError' ? 'refused' : 'error ' + error.message);
    }`;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    stdio: ['pipe', 'pipe', 'inherit'],
    timeout: 25_000,
  });
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
  const outcome = new Promise<string>((resolve, reject) => {
    let out = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      out += chunk;
      const newline = out.indexOf('\n');
      if (newline !== -1) resolve(out.slice(0, newline));
    });
    child.once('error', reject);
    child.once('close', (code, signal) => {
      reject(
        new Error(`Claimant exited before reporting an outcome (${signal ?? code ?? 'unknown'})`),
      );
    });
  });
  return { outcome, closed, release: () => child.stdin.end() };
}

async function competingClaims(dir: string, ports: number[]): Promise<string[]> {
  const children = ports.map((port) => claimInChild(dir, port));
  try {
    return await Promise.all(children.map(({ outcome }) => outcome));
  } finally {
    // A winner stays live and holds the file until both attempts report.
    for (const child of children) child.release();
    await Promise.all(children.map(({ closed }) => closed));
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
    writeFileSync(
      path.join(dir, SERVER_PID_FILE),
      JSON.stringify({ pid: deadPid(), port: 4000, startedAt: 'x' }),
    );
    const outcomes = await competingClaims(dir, [3000, 3001]);
    expect(outcomes.sort()).toEqual(['held', 'refused']);
  }, 30_000);

  it('refuses a stale takeover if another starter claims the directory during the replacement', async () => {
    const dir = dataDir();
    const lock = path.join(dir, SERVER_PID_FILE);
    writeFileSync(lock, JSON.stringify({ pid: deadPid(), port: 4000, startedAt: 'x' }));
    const link = fs.link.bind(fs);
    const takeoverClaim = `${lock}.${process.pid}.`;
    let takeoverLinks = 0;
    let release: (() => void) | undefined;
    const mockLink = vi.spyOn(fs, 'link').mockImplementation(async (source, destination) => {
      if (typeof source === 'string' && source.startsWith(takeoverClaim) && ++takeoverLinks === 2) {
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

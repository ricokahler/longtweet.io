import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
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

describe('.server.pid', () => {
  it('writes pid, port and start time, and removes the file on release', () => {
    const dir = dataDir();
    const release = claimServerPid(dir, 3000, { now: () => new Date('2026-11-29T12:00:00Z') });
    const file = path.join(dir, SERVER_PID_FILE);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      pid: process.pid,
      port: 3000,
      startedAt: '2026-11-29T12:00:00.000Z',
    });
    release();
    expect(existsSync(file)).toBe(false);
    release();
  });

  it('refuses a data directory that a live server is using', () => {
    const dir = dataDir();
    // The parent of this test process is certainly alive.
    claimServerPid(dir, 4000, { pid: process.ppid });
    expect(() => claimServerPid(dir, 3000)).toThrow(DataDirInUseError);
    expect(readServerPid(dir)).toMatchObject({ pid: process.ppid, port: 4000 });
  });

  it('replaces a stale file whose process is gone, with a warning', () => {
    const dir = dataDir();
    const pid = deadPid();
    writeFileSync(
      path.join(dir, SERVER_PID_FILE),
      JSON.stringify({ pid, port: 4000, startedAt: 'x' }),
    );
    const warnings: string[] = [];
    claimServerPid(dir, 3000, { warn: (message) => warnings.push(message) });
    expect(readServerPid(dir)).toMatchObject({ pid: process.pid, port: 3000 });
    expect(warnings).toEqual([expect.stringContaining(`pid ${pid} is not running`)]);
  });

  it('never removes a file that names another process', () => {
    const dir = dataDir();
    const release = claimServerPid(dir, 3000);
    writeFileSync(
      path.join(dir, SERVER_PID_FILE),
      JSON.stringify({ pid: process.ppid, port: 4000, startedAt: 'x' }),
    );
    release();
    expect(readServerPid(dir)).toMatchObject({ pid: process.ppid });
  });
});

import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  accountsForWrite,
  cleanupMarker,
  counterTotal,
  HANDLE_PATTERN,
  MAX_ACCOUNTS,
  newAccount,
  parseRecoveryFile,
} from './lib/accounts.js';
import {
  accountsNeeded,
  checkPassthrough,
  cleanupConfirmed,
  markerPath,
  parseArgs,
  writeRecoveryFile,
} from './run.mjs';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tempDir() {
  const dir = mkdtempSync(path.join(tmpdir(), 'longtweet-recovery-'));
  dirs.push(dir);
  return path.join(dir, '.recovery');
}

describe('load test accounts', () => {
  it('names every account lt_load_ plus 12 random characters, with a long password', () => {
    const a = newAccount();
    const b = newAccount();
    expect(a.handle).toMatch(HANDLE_PATTERN);
    expect(a.handle).not.toBe(b.handle);
    expect(a.password.length).toBeGreaterThanOrEqual(64);
  });

  it('spreads publishes over enough accounts for the 30 posts per hour limit', () => {
    expect(accountsForWrite(2, 10)).toBe(1); // 20 posts
    expect(accountsForWrite(10, 10)).toBe(4); // 100 posts
    expect(accountsForWrite(1, 120)).toBe(3); // 60 in the busiest hour
  });

  it('refuses runs that would need more sign-ins than the rate limit allows', () => {
    expect(MAX_ACCOUNTS * 2).toBeLessThanOrEqual(10);
    expect(accountsNeeded('read', {})).toBe(1);
    expect(accountsNeeded('write', {})).toBe(1);
    expect(() => accountsNeeded('write', { PUBLISH_PER_MINUTE: '20' })).toThrow(/Lower the rate/);
  });

  it('accepts only load-test accounts from a recovery file', () => {
    const good = { test: 'read', target: 'x', createdAt: 'now', accounts: [newAccount()] };
    expect(parseRecoveryFile(JSON.stringify(good)).accounts).toHaveLength(1);
    const real = { ...good, accounts: [{ handle: 'rico', password: 'x' }] };
    expect(() => parseRecoveryFile(JSON.stringify(real))).toThrow(/not a load-test account/);
    expect(() => parseRecoveryFile(JSON.stringify({ ...good, accounts: [] }))).toThrow(
      /no accounts/,
    );
  });
});

describe('load/run.mjs', () => {
  it('writes the recovery file before anything is sent, readable only by you', () => {
    const dir = tempDir();
    const record = {
      test: 'write',
      target: 'https://d1234abcdef.cloudfront.net',
      createdAt: '2026-11-29T12:00:00.000Z',
      accounts: [newAccount(), newAccount()],
    };
    const file = writeRecoveryFile(dir, record);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(parseRecoveryFile(readFileSync(file, 'utf8'))).toEqual(record);
    // Never overwrites an existing recovery file.
    expect(() => writeRecoveryFile(dir, record)).toThrow();
  });

  it('parses its arguments', () => {
    expect(parseArgs(['read', '--target', 'https://x.example', '--', '--quiet'])).toEqual({
      command: 'read',
      target: 'https://x.example',
      file: undefined,
      expectStage: 'staging',
      extra: ['--quiet'],
    });
    expect(parseArgs(['write', '--expect-stage', 'dev-rico']).expectStage).toBe('dev-rico');
    expect(() => parseArgs(['write', '--expect-stage', 'production'])).toThrow(/non-production/);
    expect(parseArgs(['cleanup', '--file', 'f.json']).file).toBe('f.json');
    expect(() => parseArgs(['delete-everything'])).toThrow(/Usage/);
    expect(() => parseArgs(['read', '--force'])).toThrow(/Unknown argument/);
  });

  it('passes only output options through to k6, never the target, stage or files', () => {
    expect(
      checkPassthrough([
        '--quiet',
        '--summary-export=load-results/read.json',
        '--out',
        'json=out.json',
        '--no-color',
      ]),
    ).toHaveLength(5);
    for (const bad of [
      ['-e', 'TARGET_URL=https://longtweet.io'],
      ['--env', 'ACCOUNTS_FILE=/tmp/x.json'],
      ['--env=EXPECT_STAGE=production'],
      ['-e', 'PEAK_RPS=10'],
      ['--config', 'k6.json'],
      ['--vus', '1000'],
      ['--summary-export'],
    ]) {
      expect(() => checkPassthrough(bad), bad.join(' ')).toThrow();
    }
  });

  it('removes a recovery file only with a zero exit and a matching completion marker', () => {
    const dir = tempDir();
    const record = {
      test: 'read',
      target: 'https://d1234abcdef.cloudfront.net',
      expectStage: 'staging',
      createdAt: '2026-11-29T12:00:00.000Z',
      accounts: [newAccount()],
    };
    const file = writeRecoveryFile(dir, record);
    // No marker: cleanup may have stopped early, even with exit 0.
    expect(cleanupConfirmed(file, 0)).toBe(false);
    writeFileSync(markerPath(file), JSON.stringify({ file: path.resolve(file), confirmed: 1 }));
    expect(cleanupConfirmed(file, 0)).toBe(true);
    expect(cleanupConfirmed(file, 108)).toBe(false);
    // A marker for another file or a different count does not count.
    writeFileSync(markerPath(file), JSON.stringify({ file: '/other.json', confirmed: 1 }));
    expect(cleanupConfirmed(file, 0)).toBe(false);
    writeFileSync(markerPath(file), JSON.stringify({ file: path.resolve(file), confirmed: 0 }));
    expect(cleanupConfirmed(file, 0)).toBe(false);
  });

  it('reads the cleanup counters from both k6 summary formats', () => {
    // Shapes captured from k6 v2.4.0, without and with --new-machine-readable-summary.
    const legacy = {
      metrics: {
        accounts_confirmed_gone: { type: 'counter', contains: 'default', values: { count: 2 } },
        cleanup_complete: { type: 'counter', contains: 'default', values: { count: 1 } },
      },
    };
    const machineReadable = {
      results: {
        metrics: [
          { name: 'iterations', type: 'counter', contains: 'default', values: { count: 1 } },
          { name: 'cleanup_complete', type: 'counter', contains: 'default', values: { count: 1 } },
          {
            name: 'accounts_confirmed_gone',
            type: 'counter',
            contains: 'default',
            values: { count: 2 },
          },
        ],
      },
    };
    for (const summary of [legacy, machineReadable]) {
      expect(counterTotal(summary, 'accounts_confirmed_gone')).toBe(2);
      expect(cleanupMarker(summary, '/r.json', 2)).toBe('{"file":"/r.json","confirmed":2}');
      // One account not confirmed, or more expected than confirmed: no marker.
      expect(cleanupMarker(summary, '/r.json', 3)).toBeNull();
    }
    expect(counterTotal({}, 'cleanup_complete')).toBe(0);
    expect(cleanupMarker({ metrics: {} }, '/r.json', 1)).toBeNull();
  });

  it('keeps recovery files out of git', () => {
    const ignore = readFileSync(path.join(import.meta.dirname, '.gitignore'), 'utf8');
    expect(ignore).toMatch(/^\.recovery\/$/m);
  });
});

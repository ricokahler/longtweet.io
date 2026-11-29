import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { runEval } from '../scripts/eval-staging';
import { E2E_BASE_URL } from './env';

// Runs the staging eval's own journey against the local e2e server (which
// reports stage "local"), to prove the script works end to end. This is not
// the live eval: that one runs against a deployed staging stack.

test('the staging eval journey passes against the local server and cleans up', async () => {
  test.setTimeout(120_000);
  const outDir = mkdtempSync(path.join(tmpdir(), 'longtweet-eval-'));
  const trace = await runEval(new URL(E2E_BASE_URL), 'local', outDir);
  expect(trace.result, JSON.stringify(trace.steps.filter((s) => !s.ok))).toBe('pass');
  expect(trace.cleanup).toMatchObject({ attempted: true, ok: true, via: 'session', status: 204 });
  expect(trace.blockedRequests).toEqual([]);
  const [file] = readdirSync(outDir);
  const written = readFileSync(path.join(outDir, file ?? ''), 'utf8');
  expect(JSON.parse(written)).toMatchObject({ result: 'pass', expectedStage: 'local' });
});

test('the staging eval refuses a target that does not report the expected stage', async () => {
  const outDir = mkdtempSync(path.join(tmpdir(), 'longtweet-eval-'));
  const trace = await runEval(new URL(E2E_BASE_URL), 'staging', outDir);
  expect(trace.result).toBe('fail');
  expect(trace.failureClass).toBe('wrong-stage');
  // It stopped before any write: no account was created, nothing to clean up.
  expect(trace.steps).toHaveLength(1);
  expect(trace.cleanup.attempted).toBe(false);
});

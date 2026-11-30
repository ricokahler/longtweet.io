import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Shared by the Playwright configs and specs. The data directory is created
// once per run and passed to the server and the tests through the environment.

export const ADMIN_TEST_TOKEN = 'synthetic-test-admin-enrollment-token';

export const E2E_PORT = Number(process.env.E2E_PORT ?? 4820);
export const E2E_BASE_URL = `http://localhost:${E2E_PORT}`;

export function e2eDataDir(): string {
  process.env.E2E_DATA_DIR ??= mkdtempSync(path.join(tmpdir(), 'longtweet-e2e-'));
  return process.env.E2E_DATA_DIR;
}

/** System Chromium locally (/usr/bin/chromium); Playwright's own build in CI. */
export function chromiumExecutable(): string | undefined {
  if (process.env.PLAYWRIGHT_CHROMIUM_PATH) return process.env.PLAYWRIGHT_CHROMIUM_PATH;
  if (!process.env.CI && existsSync('/usr/bin/chromium')) return '/usr/bin/chromium';
  return undefined;
}

import { defineConfig } from '@playwright/test';
import { chromiumExecutable, E2E_BASE_URL, E2E_PORT, e2eDataDir } from './e2e/env';

// npm run screenshots: saves home, compose, post and my-posts at phone and
// desktop sizes into screenshots/ (gitignored).

const dataDir = e2eDataDir();

export default defineConfig({
  testDir: 'e2e',
  testMatch: /screenshots\.spec\.ts/,
  workers: 1,
  reporter: [['list']],
  use: { baseURL: E2E_BASE_URL, launchOptions: { executablePath: chromiumExecutable() } },
  webServer: {
    command: 'npx tsx e2e/serve.ts',
    url: `${E2E_BASE_URL}/api/health`,
    reuseExistingServer: false,
    timeout: 60_000,
    env: {
      DATA_DIR: dataDir,
      PORT: String(E2E_PORT),
      HOST: '127.0.0.1',
      SITE_URL: E2E_BASE_URL,
      SIGNUPS: 'open',
      AUTH_ATTEMPTS_PER_WINDOW: '200',
    },
  },
});

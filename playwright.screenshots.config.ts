import { defineConfig } from '@playwright/test';
import { chromiumExecutable, E2E_BASE_URL, E2E_PORT, e2eDataDir } from './e2e/env';

// npm run screenshots: saves the main screens at phone and desktop sizes,
// light and dark, into screenshots/ (gitignored; CI keeps them as an
// artifact). Sign in with X is switched on with dummy keys so the sign-in
// screen shows it; nothing here ever talks to X.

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
      // e2e/serve.ts writes its fixtures only in this mode.
      E2E_FIXTURES: '1',
      PORT: String(E2E_PORT),
      HOST: '127.0.0.1',
      SITE_URL: E2E_BASE_URL,
      SIGNUPS: 'open',
      AUTH_ATTEMPTS_PER_WINDOW: '200',
      X_CONSUMER_KEY: 'screenshots-only',
      X_CONSUMER_SECRET: 'screenshots-only',
    },
  },
});

import { defineConfig, devices } from '@playwright/test';
import {
  ADMIN_TEST_TOKEN,
  chromiumExecutable,
  E2E_BASE_URL,
  E2E_PORT,
  e2eDataDir,
} from './e2e/env';

// End-to-end tests against the real local server (built app + API + fs
// storage in a temporary data directory). Run `npm run build` first.

const dataDir = e2eDataDir();

export default defineConfig({
  testDir: 'e2e',
  testMatch: /.*\.spec\.ts/,
  testIgnore: /screenshots\.spec\.ts/,
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: [['list'], ['html', { open: 'never', outputFolder: 'playwright-report' }]],
  use: {
    baseURL: E2E_BASE_URL,
    trace: 'retain-on-failure',
    launchOptions: { executablePath: chromiumExecutable() },
  },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        launchOptions: { executablePath: chromiumExecutable() },
      },
    },
  ],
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
      ADMIN_ENROLLMENT_TOKEN: ADMIN_TEST_TOKEN,
      AUTH_ATTEMPTS_PER_WINDOW: '200',
      // One post per export part, so the journey exercises multi-part downloads.
      EXPORT_PART_MAX_POSTS: '1',
    },
  },
});

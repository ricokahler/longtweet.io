// Starts the local server (the built app, static mode) for Playwright, with
// a fresh data directory. playwright.config.ts passes DATA_DIR and PORT.
// The fixtures are written first, by this same process, holding the data
// directory's lock (the server then finds the lock already its own).
//
// Fixture mode: only the Playwright configs start this file, and they set
// E2E_FIXTURES=1. A normal start (npm run dev, npm start, the Lambda) never
// loads it, so the fixtures and their session file exist only here.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createFsStorage } from '../src/server/adapters/fs';
import { claimServerPid } from '../src/server/server-pid';
import { FIXTURE_SESSION_FILE, seedE2eFixtures } from './fixtures';

if (process.env.E2E_FIXTURES !== '1') {
  throw new Error('e2e/serve.ts is for Playwright only: E2E_FIXTURES=1 must be set');
}
const dataDir = process.env.DATA_DIR;
if (!dataDir) throw new Error('DATA_DIR must be set');
mkdirSync(dataDir, { recursive: true });
await claimServerPid(dataDir, Number(process.env.PORT));
const session = await seedE2eFixtures(createFsStorage(dataDir), process.env.SITE_URL ?? '');
// Rico's session, for the tests to read, next to the lock in this run's
// throwaway data directory.
writeFileSync(path.join(dataDir, FIXTURE_SESSION_FILE), JSON.stringify(session), { mode: 0o600 });
await import('../src/server/local');

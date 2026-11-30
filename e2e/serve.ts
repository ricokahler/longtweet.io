// Starts the local server (the built app, static mode) for Playwright, with
// a fresh data directory. playwright.config.ts passes DATA_DIR and PORT.
// The fixtures are written first, by this same process, holding the data
// directory's lock (the server then finds the lock already its own).
import { mkdirSync } from 'node:fs';
import { createFsStorage } from '../src/server/adapters/fs';
import { claimServerPid } from '../src/server/server-pid';
import { seedE2eFixtures } from './fixtures';

const dataDir = process.env.DATA_DIR;
if (!dataDir) throw new Error('DATA_DIR must be set');
mkdirSync(dataDir, { recursive: true });
await claimServerPid(dataDir, Number(process.env.PORT));
await seedE2eFixtures(createFsStorage(dataDir), process.env.SITE_URL ?? '');
await import('../src/server/local');

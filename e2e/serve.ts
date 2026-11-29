// Starts the local server (the built app, static mode) for Playwright, with
// a fresh data directory. playwright.config.ts passes DATA_DIR and PORT.
import { mkdirSync } from 'node:fs';

const dataDir = process.env.DATA_DIR;
if (!dataDir) throw new Error('DATA_DIR must be set');
mkdirSync(dataDir, { recursive: true });
await import('../src/server/local');

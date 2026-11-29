#!/usr/bin/env node
// Runs a load test so that every throwaway account is cleaned up, even when a
// sign-up succeeds on the server but its response never arrives, or k6 dies.
//
//   node load/run.mjs read  --target https://<staging>.cloudfront.net [-- <k6 args>]
//   node load/run.mjs write --target https://<staging>.cloudfront.net [-- <k6 args>]
//   node load/run.mjs cleanup --file load/.recovery/<file>.json
//
// 1. Before k6 sends anything, the handles and passwords of the accounts the
//    run will create are written to load/.recovery/ (gitignored, mode 0600).
// 2. k6 runs the test with that file (setup signs the accounts up, teardown
//    deletes their posts and the accounts).
// 3. Then cleanup.js signs in to every listed account again: an account that
//    still exists is emptied and deleted, one that does not is confirmed gone.
//    Only when every account is confirmed gone is the recovery file removed.
//
// Settings for the tests (PEAK_RPS, PUBLISH_PER_MINUTE, EXPECT_STAGE, ...) are
// read from the environment, as k6 does. K6_BIN picks the k6 binary.
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { accountsForWrite, MAX_ACCOUNTS, newAccount, parseRecoveryFile } from './lib/accounts.js';
import { parseTarget, positiveNumber } from './lib/target.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const RECOVERY_DIR = path.join(HERE, '.recovery');

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (!['read', 'write', 'cleanup'].includes(command)) {
    throw new Error(
      'Usage: node load/run.mjs <read|write|cleanup> --target <url> | --file <path> [-- <k6 args>]',
    );
  }
  const options = { command, target: undefined, file: undefined, extra: [] };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === '--target') options.target = rest[++i];
    else if (arg === '--file') options.file = rest[++i];
    else if (arg === '--') {
      options.extra = rest.slice(i + 1);
      break;
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

/** How many accounts a run needs, from the same settings k6 will read. */
export function accountsNeeded(command, env) {
  if (command === 'read') return 1;
  const perMinute = positiveNumber(env.PUBLISH_PER_MINUTE, 2, 'PUBLISH_PER_MINUTE');
  const minutes = positiveNumber(env.DURATION_MINUTES, 10, 'DURATION_MINUTES');
  const needed = accountsForWrite(perMinute, minutes);
  if (needed > MAX_ACCOUNTS) {
    throw new Error(
      `PUBLISH_PER_MINUTE=${perMinute} needs ${needed} accounts, more than the ${MAX_ACCOUNTS} the app's sign-in rate limit allows from one IP. Lower the rate.`,
    );
  }
  return needed;
}

/** Writes the recovery file before anything is sent. Never overwrites one. */
export function writeRecoveryFile(dir, record) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const stamp = record.createdAt.replace(/[:.]/g, '-');
  const file = path.join(dir, `${record.test}-${stamp}-${process.pid}.json`);
  writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  return file;
}

function k6(args) {
  const bin = process.env.K6_BIN || 'k6';
  const result = spawnSync(bin, args, { stdio: 'inherit' });
  if (result.error) throw new Error(`Could not run ${bin}: ${result.error.message}`);
  return result.status ?? 1;
}

export function runCleanup(file) {
  const record = parseRecoveryFile(readFileSync(file, 'utf8'));
  const { origin } = parseTarget(record.target);
  console.log(`\nCleanup: checking ${record.accounts.length} throwaway account(s) from ${file}`);
  const status = k6([
    'run',
    '--quiet',
    '-e',
    `TARGET_URL=${origin}`,
    '-e',
    `ACCOUNTS_FILE=${path.resolve(file)}`,
    path.join(HERE, 'cleanup.js'),
  ]);
  if (status === 0) {
    unlinkSync(file);
    console.log('Cleanup: every throwaway account is gone; recovery file removed.');
  } else {
    console.error(
      `Cleanup incomplete. The recovery file is kept: ${file}\nTry again with: node load/run.mjs cleanup --file ${file}`,
    );
  }
  return status;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.command === 'cleanup') {
    if (!options.file) throw new Error('Give --file <recovery file>.');
    process.exitCode = runCleanup(options.file);
    return;
  }
  // Refuses production hosts before anything is written or sent.
  const { origin } = parseTarget(options.target);
  const accounts = Array.from({ length: accountsNeeded(options.command, process.env) }, newAccount);
  const file = writeRecoveryFile(RECOVERY_DIR, {
    test: options.command,
    target: origin,
    createdAt: new Date().toISOString(),
    accounts,
  });
  console.log(`Recovery file (keep it until cleanup confirms the accounts are gone): ${file}`);

  // Ctrl+C reaches k6 directly; it runs its teardown and exits. Stay alive
  // for the cleanup pass that follows.
  process.on('SIGINT', () => undefined);
  const testStatus = k6([
    'run',
    '-e',
    `TARGET_URL=${origin}`,
    '-e',
    `ACCOUNTS_FILE=${file}`,
    ...options.extra,
    path.join(HERE, `${options.command}.js`),
  ]);
  const cleanupStatus = runCleanup(file);
  process.exitCode = testStatus !== 0 ? testStatus : cleanupStatus;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  }
}

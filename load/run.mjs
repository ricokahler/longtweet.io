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
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { accountsForWrite, MAX_ACCOUNTS, newAccount, parseRecoveryFile } from './lib/accounts.js';
import { parseTarget, positiveNumber } from './lib/target.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const RECOVERY_DIR = path.join(HERE, '.recovery');

/**
 * k6 options that may follow `--`. Only output and display options: nothing
 * that can set the target, the stage, the recovery file or the script's
 * environment (-e, --env, --config and the rest are refused). Test settings
 * such as PEAK_RPS are read from the environment instead.
 */
const PASSTHROUGH_FLAGS = new Set(['-q', '--quiet', '--no-color']);
const PASSTHROUGH_WITH_VALUE = new Set(['--summary-export', '--out', '-o', '--summary-mode']);

export function checkPassthrough(args) {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (PASSTHROUGH_FLAGS.has(arg)) continue;
    const [name, inline] = arg.startsWith('--') ? arg.split(/=(.*)/s, 2) : [arg, undefined];
    if (PASSTHROUGH_WITH_VALUE.has(name)) {
      if (inline === undefined) {
        const value = args[i + 1];
        if (value === undefined || value.startsWith('-')) throw new Error(`${name} needs a value`);
        i += 1;
      }
      continue;
    }
    throw new Error(
      `k6 option ${JSON.stringify(arg)} is not allowed after --. Allowed: ${[...PASSTHROUGH_FLAGS, ...PASSTHROUGH_WITH_VALUE].join(', ')}. Set test settings as environment variables.`,
    );
  }
  return args;
}

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (!['read', 'write', 'cleanup'].includes(command)) {
    throw new Error(
      'Usage: node load/run.mjs <read|write|cleanup> --target <url> [--expect-stage <name>] | --file <path> [-- <k6 output options>]',
    );
  }
  const options = {
    command,
    target: undefined,
    file: undefined,
    expectStage: 'staging',
    extra: [],
  };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === '--target') options.target = rest[++i];
    else if (arg === '--file') options.file = rest[++i];
    else if (arg === '--expect-stage') options.expectStage = rest[++i];
    else if (arg === '--') {
      options.extra = checkPassthrough(rest.slice(i + 1));
      break;
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  if (
    !/^[a-z][a-z0-9-]{1,23}$/.test(options.expectStage ?? '') ||
    options.expectStage === 'production'
  ) {
    throw new Error('--expect-stage must name a non-production stage, for example staging.');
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

/** cleanup.js writes this only after it confirmed every account is gone. */
export function markerPath(file) {
  return `${path.resolve(file)}.done`;
}

/** True only for a marker that cleanup.js wrote for exactly this file. */
export function cleanupConfirmed(file, status) {
  const marker = markerPath(file);
  if (status !== 0 || !existsSync(marker)) return false;
  try {
    const done = JSON.parse(readFileSync(marker, 'utf8'));
    const record = parseRecoveryFile(readFileSync(file, 'utf8'));
    return done.file === path.resolve(file) && done.confirmed === record.accounts.length;
  } catch {
    return false;
  }
}

export function runCleanup(file) {
  const record = parseRecoveryFile(readFileSync(file, 'utf8'));
  const { origin } = parseTarget(record.target);
  const marker = markerPath(file);
  if (existsSync(marker)) unlinkSync(marker);
  console.log(`\nCleanup: checking ${record.accounts.length} throwaway account(s) from ${file}`);
  const status = k6([
    'run',
    '--quiet',
    '-e',
    `TARGET_URL=${origin}`,
    '-e',
    `ACCOUNTS_FILE=${path.resolve(file)}`,
    '-e',
    `MARKER_FILE=${marker}`,
    '-e',
    `EXPECT_STAGE=${record.expectStage ?? 'staging'}`,
    path.join(HERE, 'cleanup.js'),
  ]);
  // Removed only with both a zero exit and the completion marker: a crash,
  // a thrown error or a k6 that exits 0 early leaves the file in place.
  if (cleanupConfirmed(file, status)) {
    unlinkSync(file);
    unlinkSync(marker);
    console.log('Cleanup: every throwaway account is gone; recovery file removed.');
    return 0;
  } else {
    console.error(
      `Cleanup incomplete. The recovery file is kept: ${file}\nTry again with: node load/run.mjs cleanup --file ${file}`,
    );
  }
  return status === 0 ? 1 : status;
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
    expectStage: options.expectStage,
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
    '-e',
    `EXPECT_STAGE=${options.expectStage}`,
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

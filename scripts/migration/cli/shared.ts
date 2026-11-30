import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, type ParseArgsConfig } from 'node:util';
import { S3Client } from '@aws-sdk/client-s3';
import {
  LocalSnapshot,
  S3SnapshotReader,
  parseLocation,
  type SnapshotReader,
} from '../snapshot/store';

/**
 * The root package runs these tools through `npm --prefix migration`, which
 * changes the working folder. npm keeps the caller's folder in INIT_CWD, so
 * relative paths resolve from where the command was typed.
 */
export function userPath(p: string): string {
  return path.resolve(process.env.INIT_CWD ?? process.cwd(), p);
}

/** Ends a command with a message and an exit code (0 prints to stdout). */
export class CliExit extends Error {
  constructor(
    message: string,
    readonly code: number,
  ) {
    super(message);
  }
}

export function args<T extends NonNullable<ParseArgsConfig['options']>>(
  options: T,
  usage: string,
  argv: string[] = process.argv.slice(2),
) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: { ...options, help: { type: 'boolean' } },
      allowPositionals: false,
      strict: true,
    });
  } catch (err) {
    throw new CliExit(`${(err as Error).message}\n\n${usage}`, 64);
  }
  if ((parsed.values as { help?: boolean }).help) throw new CliExit(usage, 0);
  return parsed.values;
}

export function fail(message: string, code = 1): never {
  throw new CliExit(message, code);
}

/** Runs a command and turns its outcome into an exit code. */
export async function runCli(command: () => Promise<number>): Promise<number> {
  try {
    return await command();
  } catch (err) {
    if (err instanceof CliExit) {
      if (err.code === 0) console.log(err.message);
      else console.error(`Error: ${err.message}`);
      return err.code;
    }
    console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
    return 2;
  }
}

/** True when this module is the script node was started with. */
export function isMain(moduleUrl: string): boolean {
  const script = process.argv[1];
  return script !== undefined && pathToFileURL(path.resolve(script)).href === moduleUrl;
}

/** A snapshot is a local folder or `s3://bucket/prefix/` (for example in the staging snapshot bucket). */
export function openSnapshot(value: string, region?: string): SnapshotReader {
  const loc = parseLocation(value.startsWith('s3://') ? value : userPath(value));
  if (loc.kind === 'local') return new LocalSnapshot(loc.dir);
  return new S3SnapshotReader(new S3Client({ region }), loc.bucket, loc.prefix);
}

export function int(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) fail(`--${name} must be a positive whole number`);
  return n;
}

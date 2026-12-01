import { promises as fs, readFileSync, unlinkSync } from 'node:fs';
import path from 'node:path';

// <dataDir>/.server.pid is an exclusive lock on a data directory for a local
// server: {"pid", "port", "startedAt"}. Tools that write to the same
// directory behind the server's back (the migration of 2020 posts, with a
// folder target) refuse to run while it names a live process.
//
// Claiming is exclusive: the record is written to a private file and then
// hard-linked into place, which fails if the lock already exists, so two
// servers starting at once cannot both hold it, and nobody ever sees a half
// written lock. A lock whose process is gone is stale; taking it over
// happens under a second, short-lived mutex (a directory, created
// atomically), so two starters cannot both replace the same stale lock.
// The server takes the lock before it writes anything, and releases it
// last, after all its work has drained.

export const SERVER_PID_FILE = '.server.pid';

export interface ServerPidRecord {
  pid: number;
  port: number;
  startedAt: string;
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it exists, it just is not ours to signal.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function parse(raw: string): ServerPidRecord | null {
  try {
    const record = JSON.parse(raw) as { pid?: unknown; port?: unknown; startedAt?: unknown };
    return typeof record.pid === 'number' && typeof record.port === 'number'
      ? {
          pid: record.pid,
          port: record.port,
          startedAt: typeof record.startedAt === 'string' ? record.startedAt : '',
        }
      : null;
  } catch {
    return null;
  }
}

/** The lock's contents, or null when there is none or it cannot be read. */
export function readServerPid(dataDir: string): ServerPidRecord | null {
  try {
    return parse(readFileSync(path.join(dataDir, SERVER_PID_FILE), 'utf8'));
  } catch {
    return null;
  }
}

export class DataDirInUseError extends Error {
  constructor(dataDir: string, other: ServerPidRecord) {
    super(
      `Another local server (pid ${other.pid}, port ${other.port}) is using ${dataDir}. Stop it, or use another DATA_DIR.`,
    );
    this.name = 'DataDirInUseError';
  }
}

function errno(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code;
}

const TAKEOVER_STALE_MS = 10_000;
const ATTEMPTS = 50;

/** Runs `work` while holding the takeover mutex (a directory next to the lock). */
async function underTakeoverMutex<T>(lock: string, work: () => Promise<T>): Promise<T | null> {
  const mutex = `${lock}.takeover`;
  try {
    await fs.mkdir(mutex);
  } catch (error) {
    if (errno(error) !== 'EEXIST') throw error;
    // Someone else is taking over. Unless their mutex is old (they died
    // holding it), wait for them.
    const stat = await fs.stat(mutex).catch(() => null);
    if (stat && Date.now() - stat.mtimeMs > TAKEOVER_STALE_MS) {
      await fs.rm(mutex, { recursive: true, force: true });
    }
    return null;
  }
  try {
    return await work();
  } finally {
    await fs.rm(mutex, { recursive: true, force: true });
  }
}

/**
 * Takes the lock for this process and returns a function that releases it
 * (only while it still names this process; safe to call more than once,
 * and synchronous, so it also works in an "exit" handler). Throws
 * DataDirInUseError when another live process holds it; takes over a stale
 * lock, saying so.
 */
export async function claimServerPid(
  dataDir: string,
  port: number,
  options: { pid?: number; now?: () => Date; warn?: (message: string) => void } = {},
): Promise<() => void> {
  const pid = options.pid ?? process.pid;
  const warn = options.warn ?? ((message) => console.warn(message));
  const lock = path.join(dataDir, SERVER_PID_FILE);
  await fs.mkdir(dataDir, { recursive: true });
  const record: ServerPidRecord = {
    pid,
    port,
    startedAt: (options.now?.() ?? new Date()).toISOString(),
  };
  const mine = `${lock}.${pid}.${process.hrtime.bigint().toString(36)}.claim`;
  await fs.writeFile(mine, `${JSON.stringify(record)}\n`);
  const release = () => {
    try {
      if (readServerPid(dataDir)?.pid === pid) unlinkSync(lock);
    } catch {
      // Already gone.
    }
  };
  const linkIfAbsent = async () => {
    try {
      await fs.link(mine, lock);
      return true;
    } catch (error) {
      if (errno(error) !== 'EEXIST') throw error;
      return false;
    }
  };
  try {
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      if (await linkIfAbsent()) return release;
      const existing = readServerPid(dataDir);
      if (existing?.pid === pid) return release;
      if (existing && isProcessAlive(existing.pid)) throw new DataDirInUseError(dataDir, existing);
      // Stale (or unreadable): replace it, but only the very lock we judged.
      const judged = await fs.readFile(lock, 'utf8').catch(() => null);
      const took = await underTakeoverMutex(lock, async () => {
        const now = await fs.readFile(lock, 'utf8').catch(() => null);
        if (now === null || now !== judged) return false;
        const stale = parse(now);
        if (stale && isProcessAlive(stale.pid)) return false;
        warn(
          stale
            ? `Replacing a stale ${SERVER_PID_FILE} (pid ${stale.pid} is not running).`
            : `Replacing an unreadable ${SERVER_PID_FILE}.`,
        );
        await fs.rm(lock, { force: true });
        // A starter taking the fast path can claim the gap. If it does,
        // leave its file in place and reread the winner on the next attempt.
        return linkIfAbsent();
      });
      if (took) return release;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`Could not take ${lock}`);
  } finally {
    await fs.rm(mine, { force: true });
  }
}

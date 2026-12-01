import { createHash } from 'node:crypto';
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
// happens under a mutex owned by a specific process, so two starters cannot
// both replace the same stale lock.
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
    if (errno(error) === 'EPERM') return true;
    if (errno(error) === 'ESRCH') return false;
    throw error;
  }
}

function parse(raw: string): ServerPidRecord | null {
  try {
    const record = JSON.parse(raw) as { pid?: unknown; port?: unknown; startedAt?: unknown };
    return typeof record.pid === 'number' &&
      Number.isSafeInteger(record.pid) &&
      record.pid > 0 &&
      typeof record.port === 'number'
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

const ATTEMPTS = 50;

async function linkIfAbsent(from: string, to: string): Promise<boolean> {
  try {
    await fs.link(from, to);
    return true;
  } catch (error) {
    if (errno(error) !== 'EEXIST') throw error;
    return false;
  }
}

async function readPidFile(file: string) {
  // Read identity and contents from the same open file, even if its name has
  // been replaced since the open.
  try {
    const handle = await fs.open(file, 'r');
    try {
      const { dev, ino, birthtimeNs } = await handle.stat({ bigint: true });
      const raw = await handle.readFile('utf8');
      return {
        identity: [dev, ino, birthtimeNs].join(':'),
        raw,
        record: parse(raw),
      };
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (errno(error) !== 'ENOENT') throw error;
    return null;
  }
}

/** Claim the next mutex for this exact stale file if its previous owner died. */
async function claimTakeover(dataDir: string, prefix: string, claim: string) {
  const deadOwners: string[] = [];
  for (let generation = 0; ; generation++) {
    const mutex = `${prefix}.${generation}`;
    if (await linkIfAbsent(claim, mutex)) return { mutex, deadOwners };
    const owner = await readPidFile(mutex);
    if (!owner) return null;
    if (!owner.record) throw new Error(`Invalid PID record in ${mutex}`);
    if (isProcessAlive(owner.record.pid)) throw new DataDirInUseError(dataDir, owner.record);
    // Keep the dead generations in place until the stale PID file is gone.
    // Unlinking one here could let two starters claim different generations.
    deadOwners.push(mutex);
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
  const mutexClaim = pid === process.pid ? mine : `${mine}.takeover`;
  const release = () => {
    try {
      if (readServerPid(dataDir)?.pid === pid) unlinkSync(lock);
    } catch {
      // Already gone.
    }
  };
  try {
    if (mutexClaim !== mine)
      await fs.writeFile(mutexClaim, `${JSON.stringify({ ...record, pid: process.pid })}\n`);
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      if (await linkIfAbsent(mine, lock)) return release;
      const judged = await readPidFile(lock);
      if (!judged) continue;
      const existing = judged.record;
      if (!existing) throw new Error(`Invalid PID record in ${lock}`);
      if (existing.pid === pid) return release;
      if (isProcessAlive(existing.pid)) throw new DataDirInUseError(dataDir, existing);

      const identity = createHash('sha256')
        .update(judged.identity)
        .update('\0')
        .update(judged.raw)
        .digest('hex');
      const takeover = await claimTakeover(dataDir, `${lock}.takeover-${identity}`, mutexClaim);
      if (!takeover) continue;
      let removed = false;
      try {
        warn(`Replacing a stale ${SERVER_PID_FILE} (pid ${existing.pid} is not running).`);
        const current = await readPidFile(lock);
        if (!current?.record || current.identity !== judged.identity || current.raw !== judged.raw)
          continue;
        if (isProcessAlive(current.record.pid))
          throw new DataDirInUseError(dataDir, current.record);
        await fs.unlink(lock);
        removed = true;
        // A starter taking the fast path can claim the gap. If it does,
        // leave its file in place and reread the winner on the next attempt.
        if (await linkIfAbsent(mine, lock)) return release;
      } finally {
        // Only the starter that removed this exact stale file retires its
        // dead mutex generations. Other starters release just their claim.
        await fs.rm(takeover.mutex, { force: true });
        if (removed)
          for (const dead of takeover.deadOwners.reverse()) await fs.rm(dead, { force: true });
      }
    }
    throw new Error(`Could not take ${lock}`);
  } finally {
    await fs.rm(mine, { force: true });
    if (mutexClaim !== mine) await fs.rm(mutexClaim, { force: true });
  }
}

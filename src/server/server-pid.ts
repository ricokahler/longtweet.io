import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

// <dataDir>/.server.pid says that a local server is using a data directory:
// {"pid", "port", "startedAt"}. Tools that write to the same directory
// behind the server's back (the migration of 2020 posts, with a folder
// target) refuse to run while it names a live process. The server writes it
// once it listens and removes it when it stops; a file whose process is gone
// is stale and does not count.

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

/** The pid file's contents, or null when there is none or it cannot be read. */
export function readServerPid(dataDir: string): ServerPidRecord | null {
  try {
    const record = JSON.parse(readFileSync(path.join(dataDir, SERVER_PID_FILE), 'utf8')) as {
      pid?: unknown;
      port?: unknown;
      startedAt?: unknown;
    };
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

export class DataDirInUseError extends Error {
  constructor(dataDir: string, other: ServerPidRecord) {
    super(
      `Another local server (pid ${other.pid}, port ${other.port}) is using ${dataDir}. Stop it, or use another DATA_DIR.`,
    );
    this.name = 'DataDirInUseError';
  }
}

/**
 * Writes the pid file for this process and returns a function that removes
 * it again (only while it still names this process). Refuses when another
 * live process holds the directory; replaces a stale file, saying so.
 */
export function claimServerPid(
  dataDir: string,
  port: number,
  options: { pid?: number; now?: () => Date; warn?: (message: string) => void } = {},
): () => void {
  const pid = options.pid ?? process.pid;
  const warn = options.warn ?? ((message) => console.warn(message));
  const file = path.join(dataDir, SERVER_PID_FILE);
  const existing = readServerPid(dataDir);
  if (existing && existing.pid !== pid) {
    if (isProcessAlive(existing.pid)) throw new DataDirInUseError(dataDir, existing);
    warn(`Replacing a stale ${SERVER_PID_FILE} (pid ${existing.pid} is not running).`);
  }
  mkdirSync(dataDir, { recursive: true });
  const record: ServerPidRecord = {
    pid,
    port,
    startedAt: (options.now?.() ?? new Date()).toISOString(),
  };
  const temp = `${file}.${pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(record)}\n`);
  renameSync(temp, file);
  return () => {
    if (readServerPid(dataDir)?.pid === pid) rmSync(file, { force: true });
  };
}

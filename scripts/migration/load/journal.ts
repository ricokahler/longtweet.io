// The run journal: a write-ahead log of every change a migration run makes
// to the target, so the run can be rolled back exactly even if it crashes.
//
// Before each write, the journal records the intent (key, the hash of the
// new value, and the previous value, saved to backups/<sha256>) and syncs it
// to disk. After the write it records the outcome. An intent with no outcome
// is ambiguous: rollback looks at the target to see whether it happened.
// If the journal cannot be written, the run stops writing at once.

import { mkdir, open, readFile, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import type { BlobPutOptions } from '../../../src/server/adapters/types';
import { sha256 } from '../util/common';
import type { TargetSpec } from './target';

export const RUN_FORMAT = 'longtweet-migration-run/2';

export interface RunHeader {
  type: 'header';
  format: typeof RUN_FORMAT;
  runId: string;
  startedAt: string;
  snapshot: { location: string };
  target: string;
  targetSpec: TargetSpec;
}

export interface PreviousValue {
  /** Content hash (KV: without the migration marker). */
  sha256: string;
  /**
   * KV only: path of the saved value, relative to the journal's folder.
   * Blobs need none: the bucket keeps every version, and rollback deletes
   * only the version the run wrote.
   */
  backup?: string;
  /** Blobs: the version that was current before this write. */
  versionId?: string;
  /** S3 precondition on the object observed before a replacement. */
  etag?: string;
  /** Write id the previous value carried (an earlier run's), or null. */
  writeId: string | null;
}

export interface IntentLine {
  type: 'intent';
  seq: number;
  store: 'kv' | 'blob';
  key: string;
  /** Post id, user id or legacy file key the write belongs to. */
  unit: string;
  unitKind: 'post' | 'user' | 'file';
  /** Unique id this write carries in the target (`<runId>:<seq>`). */
  writeId: string;
  /** Content hash of the new value (KV: without the migration marker). */
  sha256: string;
  commit?: true;
  /** What the key held before, or null when the write creates it. */
  previous: PreviousValue | null;
  /** Put options to restore a previous blob with. */
  options?: BlobPutOptions;
  /**
   * Blob replacements: journaled as uncertain before the PUT is sent. Only
   * an outcome that confirms the version it replaced clears it; until then
   * rollback refuses the post.
   */
  uncertain?: true;
}

export type EntryStatus = 'done' | 'not-applied' | 'reverted' | 'ambiguous';

export interface OutcomeLine {
  type: 'outcome';
  seq: number;
  status: EntryStatus;
  reason?: string;
  /** Blobs: the version the write created (S3 VersionId). */
  versionId?: string;
  /**
   * Blobs that replaced a version: the version just below ours right after
   * the write, which is the one that was current before it. Rollback checks
   * that exactly this version still exists before it deletes ours.
   */
  predecessorVersionId?: string;
  /**
   * Blobs: the version right below ours after the write was not the one
   * read just before it. Rollback cannot undo this write exactly and
   * refuses its post.
   */
  predecessorUnconfirmed?: boolean;
}

export interface JournalEntry extends Omit<IntentLine, 'type'> {
  status: EntryStatus;
  putSentAt?: string;
  putAttemptId?: string;
  putSettled?: boolean;
  putRefused?: boolean;
  putNeverDispatched?: boolean;
  putReplayReady?: boolean;
  expiredPuts?: string[];
  legacyRecheckAt?: string;
  reason?: string;
  versionId?: string;
  predecessorVersionId?: string;
  predecessorUnconfirmed?: boolean;
}

/** Stops the whole run at once: no further writes are attempted. */
export class StopRun extends Error {}

export class JournalError extends StopRun {}

export class LedgerUnavailable extends StopRun {}

export type WriteJournal = Pick<RunJournal, 'runId' | 'intent' | 'outcome' | 'backup'> & {
  assertAvailable?: () => void;
  /** Prepare a receipt handle before trying to arm the PUT against the observed version. */
  preparePut?: (
    seq: number,
    sha256: string,
    previous: { etag: string; versionId: string } | null,
  ) => {
    id: string;
    arm(): Promise<void>;
    sent(): Promise<void>;
    refused(): Promise<void>;
    neverDispatched(): Promise<void>;
  };
};

/** The run's lock is no longer its own (expired, or a successor took it): stop at once. */
export class LockLost extends StopRun {}

export class RunJournal {
  readonly #fh: FileHandle;
  #seq = 0;
  #chain: Promise<unknown> = Promise.resolve();
  #broken: Error | null = null;

  private constructor(
    fh: FileHandle,
    readonly dir: string,
    readonly runId: string,
  ) {
    this.#fh = fh;
  }

  /** Creates the journal; refuses a folder that already holds one. */
  static async create(
    dir: string,
    header: Omit<RunHeader, 'type' | 'format'>,
  ): Promise<RunJournal> {
    await mkdir(path.join(dir, 'backups'), { recursive: true });
    const fh = await open(path.join(dir, 'written.jsonl'), 'wx');
    const journal = new RunJournal(fh, dir, header.runId);
    await journal.#append({ type: 'header', format: RUN_FORMAT, ...header });
    return journal;
  }

  /** Lines are appended one at a time, each synced before the call returns. */
  #append(line: object): Promise<void> {
    const next = this.#chain.then(async () => {
      if (this.#broken) throw this.#broken;
      try {
        await this.#fh.appendFile(`${JSON.stringify(line)}\n`);
        await this.#fh.datasync();
      } catch (err) {
        this.#broken = new JournalError(`run journal write failed: ${(err as Error).message}`);
        throw this.#broken;
      }
    });
    this.#chain = next.catch(() => undefined);
    return next;
  }

  /** Saves a previous value under backups/<sha256> and returns its relative path. */
  async backup(bytes: Uint8Array): Promise<string> {
    if (this.#broken) throw this.#broken;
    const name = path.join('backups', sha256(bytes));
    try {
      const fh = await open(path.join(this.dir, name), 'w');
      try {
        await fh.writeFile(bytes);
        await fh.datasync();
      } finally {
        await fh.close();
      }
    } catch (err) {
      this.#broken = new JournalError(`run journal backup failed: ${(err as Error).message}`);
      throw this.#broken;
    }
    return name;
  }

  /** Records what is about to be written; returns the write's seq and id. */
  async intent(
    entry: Omit<IntentLine, 'type' | 'seq' | 'writeId'>,
  ): Promise<{ seq: number; writeId: string }> {
    const seq = ++this.#seq;
    const writeId = `${this.runId}:${seq}`;
    await this.#append({ type: 'intent', seq, writeId, ...entry });
    return { seq, writeId };
  }

  async outcome(
    seq: number,
    status: OutcomeLine['status'],
    extra: Pick<
      OutcomeLine,
      'reason' | 'versionId' | 'predecessorVersionId' | 'predecessorUnconfirmed'
    > = {},
  ): Promise<void> {
    await this.#append({ type: 'outcome', seq, status, ...extra });
  }

  async close(): Promise<void> {
    await this.#chain;
    await this.#fh.close();
  }
}

/** Reads a journal (written.jsonl) back into its header and entries. */
export async function readJournal(
  file: string,
): Promise<{ header: RunHeader; entries: JournalEntry[] }> {
  const text = await readFile(file, 'utf8');
  let header: RunHeader | undefined;
  const intents = new Map<number, JournalEntry>();
  for (const raw of text.split('\n')) {
    if (!raw.trim()) continue;
    let line: RunHeader | IntentLine | OutcomeLine;
    try {
      line = JSON.parse(raw) as RunHeader | IntentLine | OutcomeLine;
    } catch {
      // A line cut short by a crash. An intent cut short was never written
      // (the write starts only after the intent is synced); an outcome cut
      // short leaves its entry ambiguous for reconciliation.
      continue;
    }
    if (line.type === 'header') header = line;
    else if (line.type === 'intent') {
      intents.set(line.seq, {
        seq: line.seq,
        store: line.store,
        key: line.key,
        unit: line.unit,
        unitKind: line.unitKind,
        writeId: line.writeId,
        sha256: line.sha256,
        previous: line.previous,
        ...(line.commit ? { commit: true as const } : {}),
        ...(line.options ? { options: line.options } : {}),
        ...(line.uncertain ? { predecessorUnconfirmed: true } : {}),
        status: 'ambiguous',
      });
    } else {
      const entry = intents.get(line.seq);
      if (entry) {
        entry.status = line.status;
        if (line.reason) entry.reason = line.reason;
        if (line.versionId) entry.versionId = line.versionId;
        if (line.predecessorVersionId) entry.predecessorVersionId = line.predecessorVersionId;
        // Settled: confirmed, or never written.
        if (line.predecessorVersionId || line.status !== 'done')
          delete entry.predecessorUnconfirmed;
        if (line.predecessorUnconfirmed) entry.predecessorUnconfirmed = true;
      }
    }
  }
  if (header?.format !== RUN_FORMAT) throw new Error(`${file} is not a migration run journal`);
  return { header, entries: [...intents.values()].sort((a, b) => a.seq - b.seq) };
}

/** Reads a saved previous value (a path from PreviousValue.backup). */
export async function readBackup(journalDir: string, backup: string): Promise<Buffer> {
  return readFile(path.join(journalDir, backup));
}

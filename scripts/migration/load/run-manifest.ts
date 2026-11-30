import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { readJournal, RUN_FORMAT, type JournalEntry, type RunHeader } from './journal';

/**
 * Everything one migration run changed, with hashes and previous values, so
 * it can be rolled back exactly. run-manifest.json is written at the end of
 * a run; if a run crashed before that, its written.jsonl journal holds the
 * same information.
 */
export interface RunManifest {
  header: RunHeader;
  finishedAt: string | null;
  entries: JournalEntry[];
  /** Folder holding the journal and backups/. */
  dir: string;
}

export async function readRunManifest(file: string): Promise<RunManifest> {
  const dir = path.dirname(file);
  if (file.endsWith('.jsonl')) {
    const { header, entries } = await readJournal(file);
    return { header, finishedAt: null, entries, dir };
  }
  const m = JSON.parse(await readFile(file, 'utf8')) as Omit<RunManifest, 'dir'>;
  if (m.header.format !== RUN_FORMAT || !Array.isArray(m.entries)) {
    throw new Error(`${file} is not a migration run manifest`);
  }
  return { ...m, dir };
}

import { sha256 } from '../util/common';
import type { JournalEntry, WriteJournal } from './journal';
import type { RunLock } from './lock';
import { isAddressableVersion, kvContentHash, kvWriteId, type MigrationStore } from './store';

// Resolve only positive evidence. A missing write can still arrive after a timeout.
export async function reconcilePending(
  entries: JournalEntry[],
  target: MigrationStore,
  journal: WriteJournal,
  lock: RunLock,
): Promise<JournalEntry[]> {
  const reconciled: JournalEntry[] = [];
  for (const entry of entries) {
    lock.assertHeld();
    if (entry.status !== 'ambiguous') {
      reconciled.push(entry);
      continue;
    }
    if (entry.store === 'kv') {
      const value = await target.kvGet(entry.key);
      if (
        value !== null &&
        kvWriteId(value) === entry.writeId &&
        kvContentHash(value) === entry.sha256
      ) {
        await lock.verify();
        await journal.outcome(entry.seq, 'done');
        reconciled.push({ ...entry, status: 'done' });
        continue;
      }
    } else {
      const versions = await target.blobVersions(entry.key);
      const matches = versions.filter((version) => version.writeId === entry.writeId);
      const version = matches.length === 1 ? matches[0] : undefined;
      if (
        version &&
        isAddressableVersion(version.versionId) &&
        (entry.versionId === undefined || entry.versionId === version.versionId)
      ) {
        const predecessor = versions[versions.indexOf(version) + 1]?.versionId;
        const blob = await target.blobGet(entry.key, version.versionId);
        if (
          blob?.versionId === version.versionId &&
          blob.writeId === entry.writeId &&
          sha256(blob.body) === entry.sha256 &&
          version.current &&
          (!entry.previous || predecessor === entry.previous.versionId) &&
          (await target.blobGet(entry.key))?.versionId === version.versionId
        ) {
          const outcome = {
            versionId: version.versionId,
            ...(entry.previous && predecessor ? { predecessorVersionId: predecessor } : {}),
          };
          await lock.verify();
          await journal.outcome(entry.seq, 'done', outcome);
          reconciled.push({ ...entry, ...outcome, status: 'done' });
          continue;
        }
      }
    }
    reconciled.push(entry);
  }
  return reconciled;
}

export function confirmedPosts(entries: JournalEntry[]) {
  const posts = new Map<string, Map<string, JournalEntry>>();
  for (const entry of entries) {
    if (entry.unitKind !== 'post' || entry.status !== 'done') continue;
    let post = posts.get(entry.unit);
    if (!post) posts.set(entry.unit, (post = new Map<string, JournalEntry>()));
    post.set(`${entry.store}:${entry.key}`, entry);
  }
  return posts;
}

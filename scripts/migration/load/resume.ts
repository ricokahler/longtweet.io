import { sha256 } from '../util/common';
import { StopRun, type JournalEntry, type WriteJournal } from './journal';
import { PUT_SETTLE_MS, type MigrationLedger } from './ledger';
import type { RunLock } from './lock';
import { readForSettlement } from './s3-deadline';
import { isAddressableVersion, kvContentHash, kvWriteId, type MigrationStore } from './store';

// Settle in-flight PUTs before any unit is allowed to write again.
export async function reconcilePending(
  entries: JournalEntry[],
  target: MigrationStore,
  journal: WriteJournal,
  lock: RunLock,
  run: { db: MigrationLedger; runId: string; fence: number },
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
      const pending = !entry.putSettled;
      if (pending && !entry.putStartedAt) {
        await lock.verify();
        await run.db.settlePut(run.runId, entry.seq, run.fence, 'unstarted');
        reconciled.push({
          ...entry,
          putSettled: true,
          status: entry.versionId ? 'ambiguous' : 'not-applied',
        });
        continue;
      }
      const retryAt =
        pending && entry.putStartedAt ? Date.parse(entry.putStartedAt) + PUT_SETTLE_MS : null;
      // Read the clock before listing so an expired window gets a final S3 check.
      const dbTime = retryAt === null ? null : Date.parse(await run.db.databaseNow());
      const versions = await readForSettlement(entry.key, (signal) =>
        target.blobVersions(entry.key, signal),
      );
      const matches = versions.filter((version) => version.writeId === entry.writeId);
      if (pending && !matches.length && !entry.putRefused) {
        if (retryAt !== null && dbTime !== null && dbTime < retryAt) {
          throw new StopRun(
            `The S3 PUT for ${entry.key} may still land. Retry at or after ${new Date(retryAt).toISOString()} (database time)`,
          );
        }
        throw new StopRun(
          `The S3 PUT for ${entry.key} is still unsettled after the 15-minute window. Retry with --resume when S3 shows the write or its refusal is recorded`,
        );
      }
      const version = matches.length === 1 ? matches[0] : undefined;
      let confirmed: { versionId: string; predecessorVersionId?: string } | undefined;
      if (
        version &&
        isAddressableVersion(version.versionId) &&
        (entry.versionId === undefined || entry.versionId === version.versionId)
      ) {
        const predecessor = versions[versions.indexOf(version) + 1]?.versionId;
        const blob = await readForSettlement(entry.key, (signal) =>
          target.blobGet(entry.key, version.versionId, signal),
        );
        if (
          blob?.versionId === version.versionId &&
          blob.writeId === entry.writeId &&
          sha256(blob.body) === entry.sha256 &&
          version.current &&
          (!entry.previous || predecessor === entry.previous.versionId) &&
          (
            await readForSettlement(entry.key, (signal) =>
              target.blobGet(entry.key, undefined, signal),
            )
          )?.versionId === version.versionId
        ) {
          confirmed = {
            versionId: version.versionId,
            ...(entry.previous && predecessor ? { predecessorVersionId: predecessor } : {}),
          };
        }
      }
      // Keep the pending gate in place until all settlement reads have finished.
      if (pending) {
        await lock.verify();
        await run.db.settlePut(
          run.runId,
          entry.seq,
          run.fence,
          matches.length ? 'visible' : 'refused',
        );
        if (!matches.length && !entry.versionId) {
          reconciled.push({ ...entry, putSettled: true, status: 'not-applied' });
          continue;
        }
      }
      if (confirmed) {
        await lock.verify();
        await journal.outcome(entry.seq, 'done', confirmed);
        reconciled.push({ ...entry, ...confirmed, status: 'done' });
        continue;
      }
      reconciled.push({ ...entry, putSettled: true });
      continue;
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

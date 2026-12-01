import { attemptOf, checkBlobHistory, isRunBlob } from './blob-proof';
import { StopRun, type JournalEntry, type WriteJournal } from './journal';
import { PUT_SETTLE_MS, type MigrationLedger } from './ledger';
import type { RunLock } from './lock';
import { readForSettlement } from './s3-deadline';
import {
  blobRunId,
  isAddressableVersion,
  kvContentHash,
  kvWriteId,
  type MigrationStore,
} from './store';

type Resume = { db: MigrationLedger; runId: string; fence: number };

// Settle or explicitly allow replay of pending PUTs before any unit can write.
export async function reconcilePending(
  entries: JournalEntry[],
  target: MigrationStore,
  journal: WriteJournal,
  lock: RunLock,
  run: Resume,
): Promise<JournalEntry[]> {
  const reconciled: JournalEntry[] = [];
  for (const entry of entries) {
    lock.assertHeld();
    if (entry.store === 'blob') {
      if (entry.expiredPuts?.length) await settleLegacyAttempts(entry, target, lock, run);
      if (
        entry.status === 'ambiguous' ||
        entry.putReplayReady ||
        (entry.putAttemptId && !entry.putSettled)
      ) {
        reconciled.push(await reconcileBlob(entry, target, journal, lock, run));
      } else reconciled.push(entry);
      continue;
    }
    if (entry.status !== 'ambiguous') {
      reconciled.push(entry);
      continue;
    }
    const value = await target.kvGet(entry.key);
    if (
      value !== null &&
      kvWriteId(value) === entry.writeId &&
      kvContentHash(value) === entry.sha256
    ) {
      await lock.verify();
      await journal.outcome(entry.seq, 'done');
      reconciled.push({ ...entry, status: 'done' });
    } else reconciled.push(entry);
  }
  return reconciled;
}

// Prior releases recorded expired attempts without timestamps or a final
// settlement. The schema upgrade starts a conservative new window for them.
async function settleLegacyAttempts(
  entry: JournalEntry,
  target: MigrationStore,
  lock: RunLock,
  run: Resume,
) {
  const attempts = entry.expiredPuts ?? [];
  const checkedAt = Date.parse(await run.db.databaseNow());
  const listed = await readForSettlement(entry.key, (signal) =>
    target.blobVersions(entry.key, signal),
  );
  const visible = new Set(
    listed
      .filter((version) => blobRunId(version) === run.runId)
      .map((version) => attemptOf(version, entry)),
  );
  const retryAt = Date.parse(entry.legacyRecheckAt ?? '') + PUT_SETTLE_MS;
  if (!Number.isFinite(retryAt))
    throw new StopRun(`Missing settlement time for the expired PUTs on ${entry.key}`);
  const elapsed = checkedAt >= retryAt;
  const settled = elapsed ? attempts : attempts.filter((attempt) => visible.has(attempt));
  await lock.verify();
  if (settled.length) await run.db.confirmExpiredPuts(run.runId, entry.seq, settled);
  if (settled.length < attempts.length)
    throw new StopRun(
      `Run ${run.runId} has an unresolved S3 PUT for ${entry.key}. Retry settlement at or after ${new Date(retryAt).toISOString()} (database time)`,
    );
}

async function reconcileBlob(
  entry: JournalEntry,
  target: MigrationStore,
  journal: WriteJournal,
  lock: RunLock,
  run: Resume,
): Promise<JournalEntry> {
  const pending = !entry.putSettled;
  const unsent = !entry.putSentAt || entry.putNeverDispatched;
  if (pending && unsent) {
    await lock.verify();
    await run.db.settlePut(run.runId, entry.seq, run.fence, 'unstarted');
    return { ...entry, putSettled: true, status: entry.versionId ? 'ambiguous' : 'not-applied' };
  }
  const retryAt = pending && entry.putSentAt ? Date.parse(entry.putSentAt) + PUT_SETTLE_MS : null;
  const dbTime = retryAt === null ? null : Date.parse(await run.db.databaseNow());
  const listed = await readForSettlement(entry.key, (signal) =>
    target.blobVersions(entry.key, signal),
  );
  const own = listed.filter((version) => blobRunId(version) === run.runId);
  const sentVisible =
    entry.putAttemptId !== undefined &&
    own.some((version) => attemptOf(version, entry) === entry.putAttemptId);
  if (
    pending &&
    retryAt !== null &&
    !sentVisible &&
    !entry.putRefused &&
    dbTime !== null &&
    dbTime < retryAt
  ) {
    throw new StopRun(
      `The S3 PUT for ${entry.key} may still land. Retry at or after ${new Date(retryAt).toISOString()} (database time)`,
    );
  }
  const history = own.length ? await checkBlobHistory(target, entry, run.runId, listed) : null;
  const current =
    history?.status === 'confirmed' && history.versions.length
      ? await readForSettlement(entry.key, (signal) => target.blobGet(entry.key, undefined, signal))
      : null;
  // This is read after the version history in case the current version changed during the proof.
  const confirmed =
    isAddressableVersion(current?.versionId) && isRunBlob(current, run.runId, entry.sha256);
  let replay = entry.putReplayReady;
  if (pending) {
    const settlement = sentVisible ? 'visible' : entry.putRefused ? 'refused' : 'expired-replayed';
    // A timed-out read above must leave the gate in place.
    await lock.verify();
    await run.db.settlePut(run.runId, entry.seq, run.fence, settlement);
    replay =
      settlement === 'visible'
        ? false
        : replay || (settlement === 'expired-replayed' && !entry.versionId);
    if (!replay && !own.length && !entry.versionId) {
      return { ...entry, putSettled: true, status: 'not-applied' };
    }
  }
  if (confirmed && current) {
    const outcome = {
      versionId: current.versionId,
      ...(entry.previous?.versionId ? { predecessorVersionId: entry.previous.versionId } : {}),
    };
    await lock.verify();
    await journal.outcome(entry.seq, 'done', outcome);
    return { ...entry, ...outcome, putSettled: true, putReplayReady: false, status: 'done' };
  }
  return {
    ...entry,
    putSettled: true,
    putReplayReady: replay && own.length === 0,
    status: replay && !own.length ? 'not-applied' : entry.status,
  };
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

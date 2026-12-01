// Writes transformed posts, users and legacy site files to the target.
//
// Each post is one unit: the writes publishPost makes (record, index entry,
// content, page). Each key is read once. Ownership is decided from that
// read, and the write is conditional on exactly that read (create if absent,
// compare-and-set on the KV value or the blob ETag otherwise), so checking
// and writing are one atomic step.
//
// The post record is the claim on a post id, for the app and the migration
// alike: it is written first, with this run's write id, and blobs are only
// written for ids whose record carries it. When a post has blobs to write,
// the record is claimed in state "publishing", the blobs are written, and a
// last write commits the record ("live"), as publishPost does.
//
// Fencing. The whole run holds the migration lock (lock.ts), during which
// the app does not write posts. Every KV write is fenced on that lock
// (store.ts), so it cannot land once the lock is gone. Blob writes cannot be
// fenced: the lease is checked immediately before every PUT and every
// DELETE, and each post ends with a fenced commit of its record. A run that
// lost its lock writes and deletes nothing more. If it stops for another
// reason (the journal fails) before a post's commit, it deletes the blob
// versions it just wrote, by version id.
//
// A run never adopts a blob it did not write: whenever it writes a post at
// all, it writes every blob of it again, as its own version under its own
// claim. Legacy site files (shared images) are append-only: created only if
// absent, never replaced, never deleted, not even by rollback.
//
// A key whose content already matches is not written or journaled. Every
// write carries a write id (see store.ts) and is journaled before it is
// made; if a unit fails half way, its earlier writes are reverted.

import type { BlobPutOptions } from '../../../src/server/adapters/types';
import { mapPool, sha256 } from '../util/common';
import {
  contentKey,
  handleKey,
  LEGACY_SOURCE,
  pageKey,
  postRecordKey,
  userKey,
  type HandleRecord,
  type UserRecord,
} from '../target/model';
import type { PlannedOp } from '../transform/transform';
import {
  LedgerUnavailable,
  LockLost,
  StopRun,
  type JournalEntry,
  type PreviousValue,
  type WriteJournal,
} from './journal';
import type { RunLock } from './lock';
import { checkBlobHistory, isRunBlob } from './blob-proof';
import { readForSettlement, S3_REQUEST_TIMEOUT_MS } from './s3-deadline';
import {
  blobRunId,
  isAddressableVersion,
  kvContentHash,
  kvWriteId,
  MissingVersionId,
  withMarker,
  type BlobVersion,
  type BlobWriteOptions,
  type Fence,
  type MigrationStore,
  type StoredBlob,
} from './store';

export type UnitKind = 'post' | 'user' | 'file';
export type UnitStatus = 'written' | 'skipped' | 'failed' | 'kept-existing' | 'deleted';

export interface UnitOutcome {
  unit: string;
  kind: UnitKind;
  status: UnitStatus;
  reason?: string;
  /** Notes about writes left out on purpose (an existing user or handle). */
  notes: string[];
  /** Each planned write and what it does to the current target. */
  plan: {
    store: 'kv' | 'blob';
    key: string;
    /**
     * claim: the post record is rewritten unchanged, to carry this run's
     * write id; rewrite: a blob of a post being written is written again,
     * unchanged, as this run's own version.
     */
    action: 'create' | 'update' | 'unchanged' | 'kept' | 'claim' | 'rewrite';
  }[];
}

export interface Unit {
  unit: string;
  kind: UnitKind;
  ops: PlannedOp[];
}

export interface LoadContext {
  target: MigrationStore;
  /** Null for a dry run: nothing is written. */
  journal: WriteJournal | null;
  blocked?(unit: Unit): boolean;
  resumePosts?: Map<string, Map<string, JournalEntry>>;
  replayBlobs?: Map<string, JournalEntry>;
  recordedPostRun?(post: string, writeId: string): Promise<string | null>;
  /** The migration lock: checked before every write, and every KV write is fenced on it. */
  lock?: RunLock;
}

export function hashOp(op: PlannedOp): string {
  return op.store === 'kv' ? kvContentHash(op.value) : sha256(op.body);
}

type Current = { store: 'kv'; value: unknown } | ({ store: 'blob' } & StoredBlob) | null;

async function readCurrent(target: MigrationStore, op: PlannedOp): Promise<Current> {
  if (op.store === 'kv') {
    const value = await target.kvGet(op.key);
    return value === null ? null : { store: 'kv', value };
  }
  const blob = await target.blobGet(op.key);
  return blob ? { store: 'blob', ...blob } : null;
}

function contentHash(c: NonNullable<Current>): string {
  return c.store === 'kv' ? kvContentHash(c.value) : sha256(c.body);
}

function storedBytes(c: NonNullable<Current>): Uint8Array {
  return c.store === 'kv' ? new TextEncoder().encode(JSON.stringify(c.value)) : c.body;
}

function writeIdOf(c: NonNullable<Current>): string | null {
  return c.store === 'kv' ? kvWriteId(c.value) : c.writeId;
}

class ConcurrentChange extends Error {}

const failed = (unit: string, kind: UnitKind, reason: string): UnitOutcome => ({
  unit,
  kind,
  status: 'failed',
  reason,
  notes: [],
  plan: [],
});

/**
 * Users and handles are only ever created: once a user record exists it
 * belongs to the app (sign-in keeps the handle current), and a handle that
 * points at someone else is left alone.
 */
function keepExisting(u: Unit, op: PlannedOp, current: NonNullable<Current>): string | null {
  if (u.kind !== 'user' || current.store !== 'kv') return null;
  if (op.key.startsWith('users/')) return 'user record already exists on the new stack; kept as is';
  const holder = (current.value as Partial<HandleRecord>).userId;
  return `handle ${op.key.slice('handles/'.length)} already belongs to ${String(holder)}`;
}

/** Applies one unit. Throws StopRun (a journal failure, a lost lock, a write without a version id), which stops the run. */
async function applyUnit(u: Unit, ctx: LoadContext): Promise<UnitOutcome> {
  // One read per key; everything below decides from, and writes against, these.
  const current = await Promise.all(u.ops.map((op) => readCurrent(ctx.target, op)));

  // A post's record is the claim on its id, for the app and the migration alike
  // (publishPost creates it with setIfAbsent before it writes any blob).
  const recordKey = u.kind === 'post' ? postRecordKey(u.unit) : null;
  const recordIndex = u.ops.findIndex((op) => op.store === 'kv' && op.key === recordKey);
  if (u.kind === 'post') {
    if (recordIndex === -1)
      return failed(u.unit, 'post', 'no post record among the planned writes');
    const record = current[recordIndex];
    if (record?.store === 'kv') {
      const value = record.value as { source?: string; deleted?: boolean };
      if (value.deleted === true) {
        // A tombstone: the author deleted this post on the new stack. Ids are
        // never reused and the post is never brought back.
        return {
          unit: u.unit,
          kind: 'post',
          status: 'deleted',
          reason: 'deleted on the new stack; not recreated',
          notes: [],
          plan: [],
        };
      }
      if (value.source !== LEGACY_SOURCE) {
        return failed(
          u.unit,
          'post',
          'the target already has a post with this id that the migration did not write',
        );
      }
    }
  }

  const history = ctx.resumePosts?.get(u.unit);
  const recordOp = u.ops[recordIndex];
  const record = current[recordIndex];
  let resumedClaim: { writeId: string; written: unknown } | null = null;
  if (history && recordOp?.store === 'kv' && record?.store === 'kv') {
    for (const entry of history.values()) {
      const index = u.ops.findIndex((op) => op.store === entry.store && op.key === entry.key);
      const value = current[index];
      const op = u.ops[index];
      if (
        !value ||
        contentHash(value) !== entry.sha256 ||
        (value.store === 'blob'
          ? !op || hashOp(op) !== entry.sha256 || blobRunId(value) !== ctx.journal?.runId
          : writeIdOf(value) !== entry.writeId)
      ) {
        return failed(u.unit, u.kind, `confirmed write for ${entry.key} changed since the run`);
      }
    }
    const checkpoint = history.get(`kv:${recordOp.key}`);
    const publishing = { ...(recordOp.value as Record<string, unknown>), state: 'publishing' };
    if (checkpoint?.sha256 === kvContentHash(publishing)) {
      resumedClaim = { writeId: checkpoint.writeId, written: record.value };
    } else if (checkpoint?.sha256 !== hashOp(recordOp)) {
      return failed(u.unit, u.kind, 'the recorded post does not match the resume plan');
    }
  } else if (history) {
    return failed(u.unit, u.kind, 'the recorded post is no longer present');
  }

  const notes: string[] = [];
  const plan: UnitOutcome['plan'] = [];
  let todo: number[] = [];
  let keptUser = false;
  let fileTaken: string | null = null;
  u.ops.forEach((op, i) => {
    const cur = current[i] ?? null;
    if (cur === null) {
      plan.push({ store: op.store, key: op.key, action: 'create' });
      todo.push(i);
      return;
    }
    if (contentHash(cur) === hashOp(op)) {
      plan.push({ store: op.store, key: op.key, action: 'unchanged' });
      if (op.store === 'blob' && ctx.replayBlobs?.has(op.key)) todo.push(i);
      return;
    }
    if (u.kind === 'file') {
      // Never replaced: whoever links to it gets the same bytes forever.
      fileTaken = `${op.key} exists on the new stack with other content; legacy site files are append-only and never replaced`;
      plan.push({ store: op.store, key: op.key, action: 'kept' });
      return;
    }
    const keep = keepExisting(u, op, cur);
    if (keep) {
      notes.push(keep);
      if (op.key.startsWith('users/')) keptUser = true;
      plan.push({ store: op.store, key: op.key, action: 'kept' });
      return;
    }
    plan.push({ store: op.store, key: op.key, action: 'update' });
    todo.push(i);
  });
  if (history && !resumedClaim && todo.length > 0)
    return failed(u.unit, u.kind, 'a committed post component no longer matches the resume plan');
  if (keptUser) {
    // The user exists on the new stack: leave their handle to the app too.
    return { unit: u.unit, kind: u.kind, status: 'kept-existing', notes, plan };
  }
  if (fileTaken) return { ...failed(u.unit, u.kind, fileTaken), plan };
  if (u.kind === 'post' && !history && ctx.recordedPostRun) {
    const writeId = record ? writeIdOf(record) : null;
    const run = writeId ? await ctx.recordedPostRun(u.unit, writeId) : null;
    if (run) {
      const matchesRun = (key: string) => {
        const blob = current[u.ops.findIndex((op) => op.store === 'blob' && op.key === key)];
        return blob?.store === 'blob' && blobRunId(blob) === run;
      };
      if (todo.length > 0 || !matchesRun(pageKey(u.unit)) || !matchesRun(contentKey(u.unit))) {
        return failed(u.unit, u.kind, 'the post changed after its confirmed import');
      }
      return { unit: u.unit, kind: u.kind, status: 'skipped', notes, plan };
    }
  } else if (todo.length === 0 && !resumedClaim) {
    return { unit: u.unit, kind: u.kind, status: 'skipped', notes, plan };
  }
  if (u.kind === 'post') {
    // A fresh ledger claim adopts each post component. A resumed claim keeps the
    // confirmed steps and writes only the rest, including the final commit.
    const claimEntry = plan[recordIndex];
    if (!resumedClaim && claimEntry?.action === 'unchanged') claimEntry.action = 'claim';
    u.ops.forEach((op, i) => {
      const entry = plan[i];
      if (
        i !== recordIndex &&
        (op.store === 'blob' || ctx.recordedPostRun) &&
        entry?.action === 'unchanged' &&
        !ctx.replayBlobs?.has(op.key) &&
        !(resumedClaim && history?.has(`${op.store}:${op.key}`))
      ) {
        entry.action = 'rewrite';
        todo.push(i);
      }
    });
    todo = todo
      .filter((i) => {
        const op = u.ops[i];
        return i !== recordIndex && !(resumedClaim && op && history?.has(`${op.store}:${op.key}`));
      })
      .sort((a, b) => a - b);
    if (!resumedClaim) todo.unshift(recordIndex);
  }
  if (!ctx.journal) return { unit: u.unit, kind: u.kind, status: 'written', notes, plan };

  const journal = ctx.journal;
  const fence = ctx.lock?.fence;
  const steps: Step[] = todo.map((i) => ({
    i,
    op: u.ops[i] as PlannedOp,
    cur: current[i] ?? null,
  }));
  // A post with blobs to write: claim the record as "publishing", write the
  // blobs, then commit the record as planned.
  const commits =
    resumedClaim !== null || (recordKey !== null && steps.some((step) => step.op.store === 'blob'));
  if (commits && !resumedClaim) {
    const [record] = steps as [Step, ...Step[]];
    const final = (record.op as KvOp).value as Record<string, unknown>;
    steps[0] = { ...record, value: { ...final, state: 'publishing' } };
  }
  if (commits && recordOp) steps.push({ i: recordIndex, op: recordOp, cur: null, commit: true });
  const applied: Applied[] = [];
  let claim = resumedClaim;
  // False while this post has blob versions its record does not commit yet.
  let committed = !commits;
  try {
    for (const step of steps) {
      const { op } = step;
      ctx.lock?.assertHeld();
      if (recordKey && op.store === 'blob') {
        const record = await ctx.target.kvGet(recordKey);
        if (claim === null || kvWriteId(record) !== claim.writeId) {
          throw new ConcurrentChange(
            `${recordKey} is no longer claimed by this run; ${op.key} not written`,
          );
        }
      }
      // The commit replaces the claim this unit just wrote.
      let cur: Current = step.commit
        ? { store: 'kv', value: (claim as { written: unknown }).written }
        : step.cur;
      const replay = op.store === 'blob' ? ctx.replayBlobs?.get(op.key) : undefined;
      const hash = op.store === 'blob' ? sha256(op.body) : kvContentHash(step.value ?? op.value);
      let alreadyLanded: BlobVersion | undefined;
      if (op.store === 'blob') {
        // Read the key again right before the PUT: the version current now is
        // the one this write replaces, and what the journal records.
        await ctx.lock?.verify();
        const now = await readForSettlement(op.key, (signal) =>
          ctx.target.blobGet(op.key, undefined, signal),
        );
        const was = cur?.store === 'blob' ? cur : null;
        if (replay) {
          if (hash !== replay.sha256)
            throw new StopRun(`${op.key}: the replay plan has different bytes from the armed PUT`);
          if (now && isRunBlob(now, journal.runId, hash)) {
            alreadyLanded = addressable(op.key, now.versionId);
          } else if (
            now?.versionId !== replay.previous?.versionId ||
            (now && sha256(now.body) !== replay.previous?.sha256)
          ) {
            throw new StopRun(
              `${op.key}: the target changed since the expired PUT. Review it before retrying`,
            );
          }
        } else if (now?.etag !== was?.etag || now?.versionId !== was?.versionId) {
          throw new ConcurrentChange(`${op.key} changed while migrating; not overwritten`);
        }
        if (now && !now.etag) throw new StopRun(`S3 returned no ETag for ${op.key}`);
        cur = now ? { store: 'blob', ...now } : null;
      }
      const value = op.store === 'kv' ? (step.value ?? op.value) : undefined;
      // KV values are saved for rollback; blobs need no copy, the bucket keeps
      // every version and rollback only ever deletes the version written here.
      const previous: PreviousValue | null = replay
        ? replay.previous
        : cur
          ? {
              sha256: contentHash(cur),
              ...(cur.store === 'kv'
                ? { backup: await journal.backup(storedBytes(cur)) }
                : { versionId: cur.versionId, etag: cur.etag }),
              writeId: writeIdOf(cur),
            }
          : null;
      ctx.lock?.assertHeld();
      const { seq, writeId } =
        replay ??
        (await journal.intent({
          store: op.store,
          key: op.key,
          unit: u.unit,
          unitKind: u.kind,
          ...(step.commit ? { commit: true as const } : {}),
          sha256: hash,
          previous,
          ...(op.store === 'blob' && op.options ? { options: op.options } : {}),
          // A replacement is uncertain from before it is sent until its outcome
          // confirms the version it replaced.
          ...(op.store === 'blob' && cur !== null ? { uncertain: true as const } : {}),
        }));
      // From here until the outcome is journaled the write is ambiguous: an
      // error may hide a write that landed. Both helpers look for this
      // write's id in the target before they report "not applied".
      journal.assertAvailable?.();
      if (op.store === 'kv') {
        const written = withMarker(value, { runId: journal.runId, writeId });
        let landed: boolean;
        try {
          landed = await writeKv(ctx.target, op.key, cur, written, writeId, fence);
        } catch (err) {
          // writeKv throws a plain error only for a DynamoDB refusal: it will
          // never land. Journaled as such before anything is undone, so a
          // rollback after a failed undo does not take it for unknown.
          if (!(err instanceof UncertainWrite) && !(err instanceof StopRun)) {
            await journal.outcome(seq, 'not-applied', {
              reason: `refused: ${(err as Error).message}`,
            });
          }
          throw err;
        }
        if (!landed) {
          await journal.outcome(seq, 'not-applied', { reason: 'the key changed while migrating' });
          throw new ConcurrentChange(`${op.key} changed while migrating; not overwritten`);
        }
        if (step.i === recordIndex && !step.commit) claim = { writeId, written };
        // Committed from the moment the commit lands, even if journaling it fails.
        if (step.commit) committed = true;
        await journal.outcome(seq, 'done');
        applied.push({ op, seq, cur, written });
      } else {
        // Uncertain until its outcome is known: while it is, nothing of this
        // post is undone, and the post stays claimed as "publishing".
        const written: Applied = { op, seq, cur, written: null, unconfirmed: true };
        applied.push(written);
        const notWritten = () => applied.splice(applied.indexOf(written), 1);
        let version: BlobVersion | null;
        const attempt = { journal, seq, sha256: hash, replay: Boolean(replay) };
        try {
          version =
            alreadyLanded ?? (await writeBlob(ctx.target, op, cur, writeId, ctx.lock, attempt));
        } catch (err) {
          if (err instanceof UncertainWrite || err instanceof StopRun) throw err;
          if (replay)
            throw new StopRun(`${op.key}: the replay was refused. Retry with --resume`, {
              cause: err,
            });
          // S3 itself refused it, every time: nothing was written.
          notWritten();
          await journal.outcome(seq, 'not-applied', { reason: (err as Error).message });
          throw err;
        }
        if (!version) {
          if (replay)
            throw new StopRun(`${op.key}: the replay precondition failed. Retry with --resume`);
          notWritten();
          await journal.outcome(seq, 'not-applied', { reason: 'the key changed while migrating' });
          throw new ConcurrentChange(`${op.key} changed while migrating; not overwritten`);
        }
        written.written = version.versionId;
        const checkHistory = Boolean(previous || replay);
        if (checkHistory) {
          const listed = await readForSettlement(op.key, (signal) =>
            ctx.target.blobVersions(op.key, signal),
          );
          const history = await checkBlobHistory(
            ctx.target,
            { key: op.key, previous, sha256: hash },
            journal.runId,
            listed,
          );
          written.unconfirmed = history.status !== 'confirmed' || !history.versions.length;
        } else written.unconfirmed = false;
        const confirmed = !written.unconfirmed;
        await verifyPutFence(ctx.lock, attempt, version);
        // A replay may have older requests still in flight. Only explicit rollback
        // checks their receipts and removes every identical version.
        written.unconfirmed = !confirmed || Boolean(replay);
        await journal.outcome(seq, 'done', {
          versionId: version.versionId,
          ...(confirmed && previous?.versionId ? { predecessorVersionId: previous.versionId } : {}),
          ...(confirmed ? {} : { predecessorUnconfirmed: true }),
        });
        if (replay) ctx.replayBlobs?.delete(op.key);
      }
    }
  } catch (err) {
    // A replaced blob whose predecessor is not confirmed cannot be undone
    // exactly: deleting it could expose older bytes. The post is left as it
    // is, claimed as "publishing", for resume to reconcile.
    const unconfirmed = applied.filter((a) => a.unconfirmed).map((a) => a.op.key);
    if (err instanceof UncertainWrite && !unconfirmed.includes(err.key)) unconfirmed.push(err.key);
    const uncertain = err instanceof UncertainWrite ? ` (${err.message})` : '';
    if (err instanceof StopRun) {
      // A lost lock: nothing more is written or deleted (the KV is fenced, and
      // every blob request checks the lease first). A failed journal with the
      // lock still held: blob versions of this post not committed yet are
      // deleted now, by version id.
      if (
        !committed &&
        !(err instanceof LockLost || err instanceof LedgerUnavailable) &&
        unconfirmed.length === 0
      ) {
        await dropBlobs(ctx.target, journal, applied, ctx.lock);
      }
      throw err;
    }
    const why =
      err instanceof ConcurrentChange ? err.message : `write failed: ${(err as Error).message}`;
    if (unconfirmed.length > 0) {
      return {
        unit: u.unit,
        kind: u.kind,
        status: 'failed',
        reason: `${why}; not undone, because what this run wrote to ${unconfirmed.join(' and ')} is uncertain (its outcome is unknown, or the version below it is not the one it replaced)${uncertain}: left as it is, and a later run reconciles it`,
        notes,
        plan,
      };
    }
    // Undo this unit's writes so the post is either fully there or not at all.
    // A write that threw and could not be found stays ambiguous in the
    // journal for resume to reconcile.
    for (const a of [...applied].reverse()) {
      try {
        journal.assertAvailable?.();
        if (
          await revert(ctx.target, a.op, a.cur, a.written, fence, ctx.lock, journal.assertAvailable)
        )
          await journal.outcome(a.seq, 'reverted');
      } catch (revertErr) {
        // A lost lock stops the undo: what is left is in the journal, for rollback.
        if (revertErr instanceof StopRun) throw revertErr;
        // Left as done; rollback of the run can still undo it.
      }
    }
    return { unit: u.unit, kind: u.kind, status: 'failed', reason: why, notes, plan };
  }
  return { unit: u.unit, kind: u.kind, status: 'written', notes, plan };
}

type KvOp = Extract<PlannedOp, { store: 'kv' }>;

interface Step {
  /** Index of the planned op. */
  i: number;
  op: PlannedOp;
  cur: Current;
  /** KV: the value to write, when it is not op.value (the "publishing" claim). */
  value?: unknown;
  /** The record's last write: from the claim to its planned value. */
  commit?: boolean;
}

interface Applied {
  op: PlannedOp;
  seq: number;
  cur: Current;
  /** KV: the value written; blob: the version id created. */
  written: unknown;
  /**
   * Blob: a write whose outcome is not known yet (sent, no answer), or a
   * replacement whose predecessor was not confirmed. Never deleted by the
   * run; its post is not undone.
   */
  unconfirmed?: boolean;
}

/**
 * Deletes the blob versions a post wrote and never committed, newest first,
 * when the run stops for a reason other than its lock (the journal failed).
 * Each delete is preceded by a lease check; best effort: a version that
 * cannot be deleted now stays in the journal as done, and rollback removes it.
 */
async function dropBlobs(
  target: MigrationStore,
  journal: WriteJournal,
  applied: readonly Applied[],
  lock: RunLock | undefined,
): Promise<void> {
  for (const a of [...applied].reverse()) {
    if (a.op.store !== 'blob' || a.written === null) continue;
    try {
      await deleteVersionChecked(target, a.op.key, a.written as string, lock);
    } catch (err) {
      if (err instanceof LockLost) return;
      continue;
    }
    await journal.outcome(a.seq, 'reverted', { reason: 'not committed' }).catch(() => undefined);
  }
}

async function kvIsOurs(target: MigrationStore, key: string, writeId: string): Promise<boolean> {
  return kvWriteId(await target.kvGet(key)) === writeId;
}

/**
 * A conditional KV write. True when the value in the target is ours. A
 * failed condition, or an error, can hide a write that did land (a retry by
 * the SDK after a lost response), so the key is checked for this write's id
 * before the answer is "no".
 */
async function writeKv(
  target: MigrationStore,
  key: string,
  cur: Current,
  written: unknown,
  writeId: string,
  fence: Fence | undefined,
): Promise<boolean> {
  // Reading the key back settles an unclear answer; when that read fails
  // too, the write may have landed (a post's commit among them), and nothing
  // of the unit may be undone.
  const readBack = async (why: string, cause: unknown) => {
    try {
      return await kvIsOurs(target, key, writeId);
    } catch (err) {
      throw new UncertainWrite(
        key,
        `${key}: ${why}, and reading it back failed too (${(err as Error).message}); its outcome is unknown`,
        { cause },
      );
    }
  };
  let ok: boolean;
  try {
    ok =
      cur === null
        ? await target.kvCreate(key, written, { fence })
        : await target.kvReplace(key, cur.store === 'kv' ? cur.value : null, written, { fence });
  } catch (err) {
    if (err instanceof StopRun) throw err;
    const why = `the write failed with ${errorName(err)} (${(err as Error).message})`;
    if (await readBack(why, err)) return true;
    // Only a refusal proves it will not land: after a timeout or a lost
    // answer it may still be on its way, whatever a read shows now.
    if (refusedByDynamo(err)) throw err;
    throw new UncertainWrite(
      key,
      `${key}: ${why}, which does not prove it was refused, and it does not show yet; it may still land, so its outcome is unknown`,
      { cause: err },
    );
  }
  // A failed condition is a refusal; the read only checks that an earlier
  // attempt by the SDK did not land it already.
  return ok || readBack('the write was refused', null);
}

/**
 * DynamoDB errors that prove a write was refused and will never be applied:
 * a failed condition, a cancelled transaction, an invalid request. Every
 * other error (a timeout, a lost connection, an internal error) leaves the
 * outcome unknown.
 */
const DYNAMO_REFUSALS = new Set([
  'ConditionalCheckFailedException',
  'TransactionCanceledException',
  'ValidationException',
]);

function refusedByDynamo(err: unknown): boolean {
  const name = (err as { name?: unknown } | null)?.name;
  return typeof name === 'string' && DYNAMO_REFUSALS.has(name);
}

/**
 * A write whose outcome is unknown: it may have landed, or still land. Its
 * post is left as it is (claimed as "publishing", or committed) for the next
 * run to reconcile by reading it.
 */
export class UncertainWrite extends Error {
  constructor(
    readonly key: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/**
 * S3 errors that it returns before it stores anything: the request was
 * refused (authentication, authorization, the request itself, the
 * preconditions). Every other error, RequestTimeout, InternalError,
 * ServiceUnavailable and SlowDown included, leaves the outcome unknown.
 */
const REFUSED_BEFORE_STORING = new Set([
  'AccessDenied',
  'AccountProblem',
  'BadDigest',
  'EntityTooLarge',
  'ExpiredToken',
  'InvalidAccessKeyId',
  'InvalidArgument',
  'InvalidBucketName',
  'InvalidDigest',
  'InvalidToken',
  'MissingContentLength',
  'NoSuchBucket',
  'PreconditionFailed',
  'RequestTimeTooSkewed',
  'SignatureDoesNotMatch',
]);

const errorName = (err: unknown) => {
  const name = (err as { name?: unknown } | null)?.name;
  return typeof name === 'string' ? name : 'an error';
};

/** True only for an S3 error answer that proves nothing was written. */
function refusedByS3(err: unknown): boolean {
  const e = err as {
    name?: unknown;
    Code?: unknown;
    $metadata?: { httpStatusCode?: unknown };
  } | null;
  const status = e?.$metadata?.httpStatusCode;
  if (status === 412) return true;
  if (typeof status !== 'number') return false;
  return [e?.name, e?.Code].some(
    (code) => typeof code === 'string' && REFUSED_BEFORE_STORING.has(code),
  );
}

/** A refusal can only confirm the write if this run's planned bytes are current. */
async function lookUpCurrent(
  target: MigrationStore,
  op: Extract<PlannedOp, { store: 'blob' }>,
  runId: string,
  hash: string,
): Promise<BlobVersion | null> {
  let current;
  try {
    current = await readForSettlement(op.key, (signal) =>
      target.blobGet(op.key, undefined, signal),
    );
  } catch (err) {
    if (err instanceof StopRun) throw err;
    throw new StopRun(
      `${op.key}: Could not read the current S3 version after the PUT was refused. Retry with --resume`,
      { cause: err },
    );
  }
  if (!current || blobRunId(current) !== runId) return null;
  if (!isRunBlob(current, runId, hash)) {
    throw new StopRun(`${op.key}: Current S3 version belongs to this run but has different bytes`);
  }
  return addressable(op.key, current.versionId);
}

interface BlobAttempt {
  journal: WriteJournal;
  seq: number;
  sha256: string;
  replay: boolean;
}

async function verifyPutFence(
  lock: RunLock | undefined,
  attempt: BlobAttempt,
  submitted?: Partial<BlobVersion>,
) {
  if (!lock) return;
  try {
    await lock.verify();
  } catch (cause) {
    const lost =
      cause instanceof LockLost
        ? cause
        : new LockLost('Could not verify the migration fence; stopping', { cause });
    await attempt.journal.outcome(
      attempt.seq,
      submitted || attempt.replay ? 'ambiguous' : 'not-applied',
      {
        ...submitted,
        reason: submitted
          ? 'Migration fence lost after the S3 PUT'
          : 'Migration fence lost before the S3 PUT',
      },
    );
    throw lost;
  }
}

/**
 * Retry only a definite refusal. A PUT whose response leaves its outcome
 * unknown stops the run before any other PUT can start.
 */
async function writeBlob(
  target: MigrationStore,
  op: Extract<PlannedOp, { store: 'blob' }>,
  cur: Current,
  writeId: string,
  lock: RunLock | undefined,
  checkpoint: BlobAttempt,
): Promise<BlobVersion | null> {
  // The SDK does not retry S3 writes (store.ts): a retry would skip the lease
  // check and could create a second version.
  for (let attempt = 1; ; attempt++) {
    const runId = checkpoint.journal.runId;
    const precondition =
      cur?.store === 'blob' ? { etag: cur.etag, versionId: cur.versionId } : null;
    const put = checkpoint.journal.preparePut?.(checkpoint.seq, checkpoint.sha256, precondition);
    let body: Uint8Array;
    let options: BlobWriteOptions;
    try {
      if (put) await put.arm();
      body = new Uint8Array(op.body);
      if (sha256(body) !== checkpoint.sha256) {
        throw new StopRun(`${op.key}: the planned bytes changed before the S3 PUT`);
      }
      options = {
        ...op.options,
        writeId,
        runId,
        ...(put ? { attemptId: put.id, preserveS3Error: true } : {}),
        abortSignal: AbortSignal.timeout(S3_REQUEST_TIMEOUT_MS),
      };
      // Reread the fence after the send mark and before entering the SDK.
      await verifyPutFence(lock, checkpoint);
      if (put) {
        await put.sent();
        await lock?.verify();
      }
      checkpoint.journal.assertAvailable?.();
      lock?.assertHeld();
      options.abortSignal?.throwIfAborted();
    } catch (cause) {
      await put?.neverDispatched();
      if (cause instanceof StopRun) throw cause;
      throw new LockLost('Could not prepare to dispatch the S3 PUT', { cause });
    }
    let version: BlobVersion | null;
    try {
      version =
        precondition === null
          ? await target.blobCreate(op.key, body, options)
          : await target.blobReplace(op.key, precondition.etag, body, options);
    } catch (err) {
      const error = err as {
        name?: string;
        Code?: string;
        $metadata?: { httpStatusCode?: number };
      } | null;
      const failedCondition = error?.$metadata?.httpStatusCode === 412;
      const refused = failedCondition || (!put && refusedByS3(err));
      if (failedCondition) await put?.refused();
      await verifyPutFence(lock, checkpoint, {});
      // No version id at all cannot be undone exactly: a hard stop.
      if (err instanceof MissingVersionId) throw new StopRun(err.message, { cause: err });
      const message = (err as Error).message;
      if (!refused) {
        const reason = `${op.key}: the PUT failed with ${errorName(err)} (${message}); its outcome is unknown and it may still land. Stopping all PUTs`;
        await checkpoint.journal.outcome(checkpoint.seq, 'ambiguous', { reason });
        throw new StopRun(reason, { cause: err });
      }
      const found = await lookUpCurrent(target, op, runId, checkpoint.sha256);
      if (
        found ||
        failedCondition ||
        error?.name === 'PreconditionFailed' ||
        error?.Code === 'PreconditionFailed'
      )
        return found;
      if (attempt >= BLOB_REQUEST_ATTEMPTS) throw err;
      continue;
    }
    if (!version) await put?.refused();
    await verifyPutFence(lock, checkpoint, version ?? {});
    return version
      ? addressable(op.key, version.versionId)
      : lookUpCurrent(target, op, runId, checkpoint.sha256);
  }
}

/** How often the run sends one S3 PUT or DELETE before it gives up on it. */
export const BLOB_REQUEST_ATTEMPTS = 3;

/**
 * Deletes exactly one version, never with a stale lease: the lease and the
 * fenced lock are checked right before each attempt (the last check after
 * the lock's read comes back), and a failed attempt is retried only while
 * the version is still there.
 */
export async function deleteVersionChecked(
  target: MigrationStore,
  key: string,
  versionId: string,
  lock: RunLock | undefined,
  beforeWrite?: () => Promise<void> | void,
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    await beforeWrite?.();
    await lock?.verify();
    // Again, synchronously: the DELETE starts in the same continuation as its final check.
    lock?.assertHeld();
    try {
      await target.blobDeleteVersion(key, versionId);
      return;
    } catch (err) {
      const still = (await target.blobVersions(key)).some((v) => v.versionId === versionId);
      if (!still) return;
      if (attempt >= BLOB_REQUEST_ATTEMPTS) throw err;
    }
  }
}

/**
 * Only a real version id can be undone exactly. S3 answers "null" for a
 * write made while the bucket's versioning is suspended: that write replaced
 * the previous null version for good, so the run stops at once.
 */
function addressable(key: string, versionId: string | undefined): BlobVersion {
  if (!isAddressableVersion(versionId)) {
    throw new StopRun(
      `${key} was written but the store returned version id "${versionId ?? ''}", which names no single version (is versioning suspended?); stopping`,
    );
  }
  return { versionId: versionId as string };
}

/**
 * Undoes this unit's own write. A KV value is put back only if the key
 * still holds what was written; a blob write is undone by deleting exactly
 * the version it created, which brings back the previous version if that
 * one was current and leaves any later version, by anyone, untouched.
 */
async function revert(
  target: MigrationStore,
  op: PlannedOp,
  cur: Current,
  written: unknown,
  fence: Fence | undefined,
  lock: RunLock | undefined,
  assertAvailable?: () => void,
): Promise<boolean> {
  if (op.store === 'kv') {
    return cur === null
      ? target.kvDeleteIf(op.key, written, { fence })
      : target.kvReplace(op.key, written, cur.store === 'kv' ? cur.value : null, { fence });
  }
  await deleteVersionChecked(target, op.key, written as string, lock, assertAvailable);
  return true;
}

/** Serializes live writes across all units. Dry runs only read and can check in parallel. */
export async function applyUnits(
  units: readonly Unit[],
  ctx: LoadContext,
  concurrency: number,
): Promise<UnitOutcome[]> {
  const state: { stopped: StopRun | null } = { stopped: null };
  const outcomes = await mapPool(
    units,
    ctx.journal ? 1 : concurrency,
    async (u): Promise<UnitOutcome> => {
      if (state.stopped) return failed(u.unit, u.kind, `not attempted: ${state.stopped.message}`);
      try {
        ctx.lock?.assertHeld();
        if (ctx.blocked?.(u))
          return failed(u.unit, u.kind, 'uncertain ledger write; needs manual review');
        return await applyUnit(u, ctx);
      } catch (err) {
        if (err instanceof StopRun) {
          state.stopped = err;
          return failed(u.unit, u.kind, err.message);
        }
        return failed(u.unit, u.kind, `write failed: ${(err as Error).message}`);
      }
    },
  );
  if (state.stopped) throw state.stopped;
  return outcomes;
}

export interface UserPlan {
  record: UserRecord;
  ownsHandle: boolean;
}

export function userUnit(u: UserPlan): Unit {
  const ops: PlannedOp[] = [
    { store: 'kv', key: userKey(u.record.id), value: u.record, ifAbsent: true },
  ];
  if (u.ownsHandle) {
    ops.push({
      store: 'kv',
      key: handleKey('x', u.record.handle),
      value: { userId: u.record.id } satisfies HandleRecord,
      ifAbsent: true,
    });
  }
  return { unit: u.record.id, kind: 'user', ops };
}

export interface LegacyFileWrite {
  key: string;
  body: Uint8Array;
  contentType: string;
}

export function fileUnit(f: LegacyFileWrite): Unit {
  const options: BlobPutOptions = {
    contentType: f.contentType,
    cacheControl: 'public, max-age=86400',
  };
  return { unit: f.key, kind: 'file', ops: [{ store: 'blob', key: f.key, body: f.body, options }] };
}

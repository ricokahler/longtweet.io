// Undoes one migration run, one unit (a post, a legacy file, a user) at a
// time, newest write first within each unit. Users come last.
//
// Key-value records: acts only if the key still carries that write's id
// (the `_migration` marker). The run created the key: delete it; the run
// replaced it: put the previous value back (from backups/). Each step is
// conditional on exactly the value just read, and fenced on the rollback's
// own migration lock. A key another run or the app wrote since is kept; a
// key deleted since stays deleted (rollback never recreates one); a key that
// still has this run's id but different content (the app edited it and kept
// the field) is kept.
//
// Blobs: the bucket is versioned. Rollback deletes every version above the
// exact predecessor with this run's ID and planned hash. A missing outcome blocks rollback
// of the unit. A "null" version id is never deleted.
//
//
// A post is one unit. Every key of it (record, index entry, body, page)
// is checked before undoing any of it. A later edit to any component keeps
// the entire post in place.
//
// Old versions expire 30 days after they stop being current. Before it
// changes anything in a post, rollback checks every blob this run replaced,
// current or not: the recorded predecessor must still exist below ours.
// If it has expired, the whole post is refused, reported, and the
// command exits 3.
//
// A user (record and handle) is kept while any post still on the stack
// belongs to them: posts of other runs, the app's, or this run's posts that
// were kept. Legacy site files are append-only and never deleted.
//
// A blob version is deleted only if it carries this run's ID and bytes, with
// the lease and the fenced lock checked immediately before the DELETE.

import { readBackup, type JournalEntry } from './journal';
import { attemptOf, checkBlobHistory } from './blob-proof';
import { deleteVersionChecked } from './load';
import type { RunLock } from './lock';
import type { RunManifest } from './run-manifest';
import { postRecordKey, userPostsPrefix } from '../target/model';
import { readForSettlement } from './s3-deadline';
import {
  blobRunId,
  isAddressableVersion,
  kvContentHash,
  kvWriteId,
  type BlobVersionInfo,
  type MigrationStore,
} from './store';

export interface KeyRef {
  store: 'kv' | 'blob';
  key: string;
}

export interface RollbackResult {
  /** Keys the run created, now deleted. */
  deleted: KeyRef[];
  /** Keys the run replaced, now holding their previous value again. */
  restored: KeyRef[];
  /** Keys gone already (deleted since the run, or the write never happened). Never recreated. */
  alreadyGone: KeyRef[];
  /** Keys whose current value is someone else's (or whose post another run claimed since). Kept. */
  notThisRun: KeyRef[];
  /** Keys of posts with a component edited since the run. */
  changedSinceRun: KeyRef[];
  /** Keys that changed while rolling back. Kept. */
  conflicts: KeyRef[];
  /** Keys of units that cannot be undone exactly (an expired earlier version, a "null" version id). Kept. */
  refused: (KeyRef & { reason: string })[];
  /** A user's record and handle, kept because posts still on the stack belong to them. */
  stillUsed: KeyRef[];
  /** Legacy site files: append-only, never deleted. */
  appendOnly: KeyRef[];
}

export interface RollbackOptions {
  target: MigrationStore;
  dryRun?: boolean;
  readBackup?: (name: string) => Promise<Buffer>;
  beforeWrite?: () => Promise<void>;
  afterPost?: (id: string, status: 'restored' | 'skipped' | 'failed') => Promise<void>;
  confirmPutAttempts?: (seq: number, attempts: string[]) => Promise<void>;
  /** The migration lock: checked before every change, and every KV change is fenced on it. */
  lock?: RunLock;
}

interface UnitEntries {
  unit: string;
  kind: JournalEntry['unitKind'];
  /** Newest first. */
  entries: JournalEntry[];
}

interface Pass {
  manifest: RunManifest;
  opts: RollbackOptions;
  result: RollbackResult;
  /** A dry run changes nothing: what each KV key would hold by now. */
  simulated: Map<string, unknown>;
  /** Keys already reported as kept: a post's commit kept its record. */
  settled: Set<string>;
}

const refOf = (e: JournalEntry): KeyRef => ({ store: e.store, key: e.key });

/** The keys of a unit whose writes may have landed (a "not applied" one is only searched for), each once. */
function unitKeys(entries: readonly JournalEntry[]): KeyRef[] {
  const seen = new Map<string, KeyRef>();
  for (const e of entries) {
    if (e.status !== 'not-applied') seen.set(`${e.store}:${e.key}`, refOf(e));
  }
  return [...seen.values()];
}

const isTombstone = (value: unknown) =>
  value !== null && typeof value === 'object' && (value as { deleted?: unknown }).deleted === true;

export async function rollback(
  manifest: RunManifest,
  opts: RollbackOptions,
): Promise<RollbackResult> {
  const result: RollbackResult = {
    deleted: [],
    restored: [],
    alreadyGone: [],
    notThisRun: [],
    changedSinceRun: [],
    conflicts: [],
    refused: [],
    stillUsed: [],
    appendOnly: [],
  };
  const pass: Pass = { manifest, opts, result, simulated: new Map(), settled: new Set() };

  // 'not-applied' entries are looked at too: the answer was "the condition
  // failed", and the search below is what proves nothing of ours is there.
  const units = new Map<string, UnitEntries>();
  for (const e of manifest.entries) {
    if (e.status === 'reverted') continue;
    const id = `${e.unitKind}:${e.unit}`;
    let u = units.get(id);
    if (!u) units.set(id, (u = { unit: e.unit, kind: e.unitKind, entries: [] }));
    u.entries.push(e);
  }
  const newestFirst = [...units.values()]
    .map((u) => ({ ...u, entries: [...u.entries].sort((a, b) => b.seq - a.seq) }))
    .sort((a, b) => (b.entries[0]?.seq ?? 0) - (a.entries[0]?.seq ?? 0));

  for (const u of newestFirst) {
    if (u.kind === 'user') continue;
    const failures =
      result.changedSinceRun.length + result.conflicts.length + result.refused.length;
    const changes = result.deleted.length + result.restored.length;
    await rollbackUnit(u, pass);
    if (u.kind !== 'post') continue;
    const failed =
      result.changedSinceRun.length + result.conflicts.length + result.refused.length > failures;
    const restored =
      result.deleted.length + result.restored.length > changes ||
      (!failed &&
        !opts.dryRun &&
        opts.afterPost &&
        (await hasOriginalValues(u, opts.target, manifest.header.runId)));
    await opts.afterPost?.(u.unit, failed ? 'failed' : restored ? 'restored' : 'skipped');
  }
  for (const u of newestFirst) if (u.kind === 'user') await rollbackUser(u, pass);
  return result;
}

// After an interrupted rollback, the checkpoint can be missing even though
// every revert happened. Confirm the exact prior state before recording it.
async function hasOriginalValues(
  u: UnitEntries,
  target: MigrationStore,
  runId: string,
): Promise<boolean> {
  const originals = new Map<string, JournalEntry>();
  for (const entry of u.entries) {
    if (entry.status === 'done') originals.set(`${entry.store}:${entry.key}`, entry);
  }
  if (originals.size === 0) return false;
  for (const entry of originals.values()) {
    const previous = entry.previous;
    if (entry.store === 'kv') {
      const value = await target.kvGet(entry.key);
      if (
        previous === null
          ? value !== null
          : value === null ||
            kvWriteId(value) !== previous.writeId ||
            kvContentHash(value) !== previous.sha256
      )
        return false;
    } else {
      const versions = await target.blobVersions(entry.key);
      const current = versions.find((version) => version.current);
      if (current?.versionId !== previous?.versionId) return false;
      if (versions.some((version) => blobRunId(version) === runId)) return false;
    }
  }
  return true;
}

function read(pass: Pass, key: string): Promise<unknown> {
  return pass.simulated.has(key)
    ? Promise.resolve(pass.simulated.get(key))
    : pass.opts.target.kvGet(key);
}

/** A post or a legacy file. */
async function rollbackUnit(u: UnitEntries, pass: Pass): Promise<void> {
  const { opts, result } = pass;
  if (u.kind === 'file') {
    // Legacy site files are append-only: shared, immutable and public. Left
    // behind, one is harmless; deleted, it could break a post that uses it.
    result.appendOnly.push(...unitKeys(u.entries));
    return;
  }
  // First, from the journal alone: a write of this post with no outcome may
  // have landed, whatever the target shows now. The whole post is refused
  // before anything is read or listed, so no error elsewhere can hide it.
  const unresolved = u.entries.filter((e) => e.status === 'ambiguous');
  if (unresolved.length > 0) {
    const reason = `${u.kind} ${u.unit} refused as a whole: ${unresolved
      .map(
        (e) =>
          `${e.store} ${e.key}: this run's write has no outcome in the journal, so it may have landed`,
      )
      .join('; ')}`;
    result.refused.push(...unitKeys(u.entries).map((ref) => ({ ...ref, reason })));
    return;
  }
  // Before changing anything: can every blob of the unit be undone exactly?
  const blobs = new Map<string, { entry: JournalEntry; versions: BlobVersionInfo[] }>();
  const problems: string[] = [];
  let changed = false;
  const runId = pass.manifest.header.runId;
  // The oldest confirmed intent records the original baseline for this key.
  // Every replay uses that intent, including the predecessor it recorded.
  for (const e of [...u.entries].reverse()) {
    if (e.store !== 'blob') continue;
    if (blobs.has(e.key)) continue;
    if (e.versionId !== undefined && !isAddressableVersion(e.versionId)) {
      problems.push(
        `${e.key} was journaled with version id "${e.versionId}", which names no single version`,
      );
      continue;
    }
    const listed = await readForSettlement(e.key, (signal) =>
      opts.target.blobVersions(e.key, signal),
    );
    const ours = listed.some((v) => blobRunId(v) === runId);
    if (e.status === 'not-applied' && !ours) continue;
    if (e.predecessorUnconfirmed && ours) {
      problems.push(
        `${e.key}: the version below this run's was not the one read before the write, so it cannot be undone exactly`,
      );
      continue;
    }
    const history = await checkBlobHistory(opts.target, e, runId, listed);
    if (history.status === 'missing-predecessor') {
      problems.push(
        `${e.key}: the version this run replaced (${e.previous?.versionId ?? 'unknown'}) no longer exists (old versions expire after 30 days); deleting ours would not bring it back`,
      );
    } else if (history.status === 'unaddressable') {
      problems.push(`${e.key}: a version above the predecessor has no addressable version ID`);
    } else if (history.status === 'changed') {
      changed = true;
    } else if (
      e.expiredPuts?.some((attempt) => !history.versions.some((v) => attemptOf(v, e) === attempt))
    ) {
      // Restoring the original ETag could let an older conditional PUT land.
      problems.push(
        `${e.key}: an expired PUT may still land after rollback; wait for it to appear or for S3 to refuse it`,
      );
    } else {
      blobs.set(e.key, { entry: e, versions: history.versions });
    }
  }
  if (problems.length > 0) {
    const reason = `${u.kind} ${u.unit} refused as a whole: ${problems.join('; ')}`;
    result.refused.push(...unitKeys(u.entries).map((ref) => ({ ...ref, reason })));
    return;
  }

  if (changed || (u.kind === 'post' && (await postChanged(u, pass)))) {
    result.changedSinceRun.push(...unitKeys(u.entries));
    return;
  }

  // Keep proof of each superseded attempt before deleting its version, so
  // rollback can resume even after those versions have been removed.
  if (!opts.dryRun) {
    for (const { entry } of blobs.values()) {
      if (entry.expiredPuts?.length) await opts.confirmPutAttempts?.(entry.seq, entry.expiredPuts);
    }
  }
  for (const e of u.entries) {
    opts.lock?.assertHeld();
    if (e.store === 'kv') await rollbackKv(e, pass);
    else {
      const blob = blobs.get(e.key);
      if (!blob) continue;
      blobs.delete(e.key);
      await rollbackBlob(blob.entry, blob.versions, pass);
    }
  }
}

/** Permit recorded current writes or the exact state already restored by a rollback. */
async function postChanged(unit: UnitEntries, pass: Pass) {
  const components = new Map<string, JournalEntry[]>();
  for (const entry of unit.entries) {
    if (entry.status !== 'done' || entry.store !== 'kv') continue;
    const key = `${entry.store}:${entry.key}`;
    const changes = components.get(key) ?? [];
    changes.push(entry);
    components.set(key, changes);
  }
  for (const changes of components.values()) {
    const original = changes.at(-1);
    if (!original) continue;
    const value = await read(pass, original.key);
    if (value === null) {
      if (original.previous) return true;
      continue;
    }
    const marker = kvWriteId(value);
    const hash = kvContentHash(value);
    if (changes.some((entry) => entry.writeId === marker && entry.sha256 === hash)) continue;
    if (original.previous?.writeId === marker && original.previous.sha256 === hash) continue;
    return true;
  }
  return false;
}

/** A user's record and handle: kept while any post still on the stack belongs to them. */
async function rollbackUser(u: UnitEntries, pass: Pass): Promise<void> {
  const prefix = userPostsPrefix(u.unit);
  for (const key of await pass.opts.target.kvList(prefix)) {
    const post = await read(pass, postRecordKey(key.slice(prefix.length)));
    if (post !== null && !isTombstone(post)) {
      pass.result.stillUsed.push(...unitKeys(u.entries));
      return;
    }
  }
  for (const e of u.entries) {
    pass.opts.lock?.assertHeld();
    await rollbackKv(e, pass);
  }
}

async function rollbackKv(e: JournalEntry, pass: Pass): Promise<void> {
  const { manifest, opts, result } = pass;
  const ref = refOf(e);
  // A post's commit replaced this run's own "publishing" claim: it is a step
  // on the way, and the claim's entry (undone next) reports the key, unless
  // the commit's own outcome already settled it.
  const ownClaim = e.previous?.writeId?.startsWith(`${manifest.header.runId}:`) === true;
  const settled = `${e.store}:${e.key}`;
  if (pass.settled.has(settled)) return;
  const cur = await read(pass, e.key);
  if (kvWriteId(cur) !== e.writeId) {
    // Not ours: never written, deleted since, or written by someone else.
    if (e.status === 'not-applied' || ownClaim) return;
    (cur === null ? result.alreadyGone : result.notThisRun).push(ref);
    return;
  }
  if (kvContentHash(cur) !== e.sha256) {
    result.changedSinceRun.push(ref);
    pass.settled.add(settled);
    return;
  }
  let previous: unknown = null;
  if (e.previous !== null) {
    if (!e.previous.backup) throw new Error(`no backup recorded for ${e.key}`);
    const bytes = await (opts.readBackup?.(e.previous.backup) ??
      readBackup(manifest.dir, e.previous.backup));
    previous = JSON.parse(bytes.toString('utf8'));
    if (kvContentHash(previous) !== e.previous.sha256) {
      throw new Error(`backup for ${e.key} is corrupt`);
    }
  }
  const done = () => {
    if (!ownClaim) (e.previous ? result.restored : result.deleted).push(ref);
  };
  if (opts.dryRun) {
    pass.simulated.set(e.key, previous);
    done();
    return;
  }
  await opts.beforeWrite?.();
  const fence = opts.lock?.fence;
  const ok =
    e.previous === null
      ? await opts.target.kvDeleteIf(e.key, cur, { fence })
      : await opts.target.kvReplace(e.key, cur, previous, { fence });
  if (!ok) {
    result.conflicts.push(ref);
    pass.settled.add(settled);
  } else done();
}

async function rollbackBlob(
  e: JournalEntry,
  versions: readonly BlobVersionInfo[],
  pass: Pass,
): Promise<void> {
  const { opts, result } = pass;
  const ref = refOf(e);
  if (!versions.length) {
    // Never landed, or already removed.
    if (e.status !== 'not-applied') result.alreadyGone.push(ref);
    return;
  }
  if (!opts.dryRun) {
    // The lease and the fenced lock, checked immediately before the DELETE.
    for (const version of versions) {
      await deleteVersionChecked(
        opts.target,
        e.key,
        version.versionId,
        opts.lock,
        opts.beforeWrite,
      );
    }
  }
  (e.previous ? result.restored : result.deleted).push(ref);
}

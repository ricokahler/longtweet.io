import { changeAccountAnalytics } from './admin/content';
import type { BlobStore, KeyValueStore } from './adapters/types';
import { revokeSessions } from './auth/sessions';
import type { CdnInvalidator } from './cdn';
import { ApiError } from './errors';
import { createHash, randomUUID } from 'node:crypto';
import {
  mapLimit,
  publishingKey,
  readPostRecord,
  reservePostId,
  retirePost,
  rollBackPublish,
  userPostKey,
  userPostsPrefix,
  withdrawPost,
  type OwnedPost,
} from './posts/store';
import type { UserPostRecord } from '../shared/types';
import { contentKey, pageKey } from '../shared/constants';
import type { HandleRecord, PostRecord, UserRecord } from '../shared/types';

// Account lifecycle under concurrency.
//
// Every change to a user record is a compare-and-set, so two requests never
// overwrite each other's change. A publish registers itself on the user
// record before writing anything and checks again when it finishes; if the
// account started deleting meanwhile, the publish removes its own post.
//
// Account deletion is a job that anyone can continue: the owner's request,
// or the scheduled sweeper once the owner is gone.
//   - The intent comes first: a deletion record, written before anything
//     else changes. Every run then marks the user "deleting" (no new publish
//     or sign-in), so a crash between the two loses nothing.
//   - Nothing is removed while a publish that started before the mark may
//     still be writing (younger than PUBLISH_GRACE_MS, which is longer than
//     the Lambda timeout).
//   - A page or body is deleted only after reading the post's record and
//     finding this account as its author (see posts/store.ts). An id with no
//     such claim, for example one a publish registered and then lost to
//     another author's post, is never deleted on this account's behalf.
//   - A post's index entry is its place on the to-do list: it goes last,
//     after both objects are confirmed gone and the record is retired.
//   - Each run does a bounded slice and says whether more is left, so a
//     large account cannot hold up a request or the other jobs.
//   - One worker at a time: a run takes a lease on the job record (owner
//     token and expiry, compare-and-set), checks before every step that
//     deletes something that the lease is still its own and not about to
//     expire, and stops otherwise. Only the lease holder removes the record,
//     after the last step.
//   - Signing up or in again as an identity whose deletion job still exists
//     is refused ("try again shortly"), and posts carry the createdAt of
//     their author's user record, so even a worker that slept through all
//     of that cannot mistake a new account's posts for the old one's.

export const PUBLISH_GRACE_MS = 30_000;

const CAS_ATTEMPTS = 10;

export const userKey = (userId: string) => `users/${userId}`;
export const handleKey = (provider: UserRecord['provider'], handle: string) =>
  `handles/${provider}:${handle.toLowerCase()}`;

export interface AccountStores {
  kv: KeyValueStore;
  blobs: BlobStore;
  cdn: CdnInvalidator;
}

/**
 * Read-modify-write of a user with compare-and-set, retried on contention.
 * `change` returns the new record, or undefined to leave it as is; it may
 * throw to abort. Returns the stored record, or null when the user is gone.
 */
export async function updateUser(
  kv: KeyValueStore,
  userId: string,
  change: (user: UserRecord) => UserRecord | undefined,
): Promise<UserRecord | null> {
  for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
    const current = await kv.getVersioned<UserRecord>(userKey(userId));
    if (!current) return null;
    const next = change(structuredClone(current.value));
    if (next === undefined) return current.value;
    if (await kv.setIfVersion(userKey(userId), next, current.version)) return next;
  }
  throw new Error('Too much contention on a user record');
}

function assertActive(user: UserRecord): void {
  if (user.status === 'deleting') throw new ApiError(409, 'account_deleting');
}

/** Records a sign-in; refuses accounts that are being deleted. */
export async function recordSignIn(
  kv: KeyValueStore,
  userId: string,
  now: string,
): Promise<UserRecord> {
  const user = await updateUser(kv, userId, (u) => {
    assertActive(u);
    return { ...u, lastSignInAt: now };
  });
  if (!user) throw new ApiError(401, 'invalid_credentials');
  return user;
}

/** Registers a publish in flight. Fails if the account is being deleted. */
export async function beginPublish(
  kv: KeyValueStore,
  userId: string,
  postId: string,
  now: string,
): Promise<void> {
  const user = await updateUser(kv, userId, (u) => {
    assertActive(u);
    return { ...u, publishing: { ...u.publishing, [postId]: now } };
  });
  if (!user) throw new ApiError(401, 'unauthorized');
}

function withoutPublishes(
  publishing: Record<string, string> | undefined,
  postIds: readonly string[],
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(publishing ?? {}).filter(([id]) => !postIds.includes(id)),
  );
}

async function forgetPublishes(
  kv: KeyValueStore,
  userId: string,
  postIds: readonly string[],
): Promise<void> {
  await updateUser(kv, userId, (u) => {
    if (!postIds.some((id) => u.publishing?.[id])) return undefined;
    return { ...u, publishing: withoutPublishes(u.publishing, postIds) };
  });
}

/** Unregisters a publish that failed before its post was stored. */
export async function abortPublish(
  kv: KeyValueStore,
  userId: string,
  postId: string,
): Promise<void> {
  await forgetPublishes(kv, userId, [postId]);
}

/**
 * Unregisters a finished publish. If the account started deleting while it
 * ran, the post is removed again (before unregistering, so a crash in
 * between still leaves the id for deletion to clean up).
 */
export async function finishPublish(
  stores: AccountStores,
  userId: string,
  post: PostRecord,
): Promise<'published' | 'rolled-back'> {
  for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
    const current = await stores.kv.getVersioned<UserRecord>(userKey(userId));
    if (!current || current.value.status === 'deleting') {
      // This call claimed the id, so what is stored under it is its own.
      await rollBackPublish(stores, post);
      await forgetPublishes(stores.kv, userId, [post.id]);
      return 'rolled-back';
    }
    const next = {
      ...current.value,
      publishing: withoutPublishes(current.value.publishing, [post.id]),
    };
    if (await stores.kv.setIfVersion(userKey(userId), next, current.version)) return 'published';
  }
  throw new Error('Too much contention on a user record');
}

export type DeletionResult = { done: true } | { done: false; retryAfterSeconds: number };

/**
 * A deletion in progress. Written before anything is removed and deleted
 * last, so the work can always be finished from it alone: by the account
 * owner retrying, or by the scheduled sweeper after the sessions are gone.
 * It also carries the job's progress.
 */
export interface DeletionRecord {
  userId: string;
  /**
   * createdAt of the user record this is about. Someone who signs in with X
   * again after deleting gets the same user id with a new createdAt; a
   * leftover record must never touch that later account.
   */
  userCreatedAt: string;
  provider: UserRecord['provider'];
  handle: string;
  startedAt: string;
  /** When a run last picked the job up. The sweeper takes the least recently touched first. */
  touchedAt: string;
  runs: number;
  /** How many of the latest runs failed in a row. */
  failedRuns: number;
  postsRemoved: number;
  /** Held by the run working on the job; absent between runs. */
  lease?: DeletionLease;
}

export interface DeletionLease {
  owner: string;
  /** Epoch ms. After this, another run may take the job over. */
  expiresAt: number;
}

/** How long a run may hold a job. Well over a run's budget and the Lambda timeout. */
export const DELETION_LEASE_MS = 60_000;
/** A run stops when its lease has less than this left: no step may outlast it. */
const LEASE_MARGIN_MS = 20_000;

/** The run's lease on its job was lost (expired, taken over, or the job is gone). */
export class DeletionLeaseLostError extends Error {
  constructor() {
    super('This run no longer holds the deletion job');
    this.name = 'DeletionLeaseLostError';
  }
}

/** Whether an account deletion for this user id is still under way (or not finished). */
export async function deletionInProgress(kv: KeyValueStore, userId: string): Promise<boolean> {
  return (await kv.get<DeletionRecord>(deletionKey(userId))) !== null;
}

/** How much one run may do before it reports back. */
export interface DeletionBudget {
  /** Most posts, and then sessions, to remove. */
  maxItems: number;
  /** Asked between small batches; true means stop and say more is left. */
  expired: () => boolean;
}

export const deletionKey = (userId: string) => `deletions/${userId}`;
export const DELETIONS_PREFIX = 'deletions/';

/** Posts (or sessions) handled together between two looks at the budget. */
const BATCH = 10;
const MORE: DeletionResult = { done: false, retryAfterSeconds: 1 };

/**
 * Records that this user asked for their account to be deleted. This is the
 * first write of a deletion: once it is there, the job gets finished, by
 * this request or by the sweeper.
 */
export async function requestDeletion(
  kv: KeyValueStore,
  user: Pick<UserRecord, 'id' | 'createdAt' | 'provider' | 'handle'>,
  now: () => number,
): Promise<void> {
  const at = new Date(now()).toISOString();
  const record: DeletionRecord = {
    userId: user.id,
    userCreatedAt: user.createdAt,
    provider: user.provider,
    handle: user.handle,
    startedAt: at,
    touchedAt: at,
    runs: 0,
    failedRuns: 0,
    postsRemoved: 0,
  };
  for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
    if (await kv.setIfAbsent(deletionKey(user.id), record)) return;
    const existing = await kv.get<DeletionRecord>(deletionKey(user.id));
    if (existing?.userCreatedAt === user.createdAt) return;
    // A leftover from an earlier account with this id: it makes way.
    if (existing) await kv.deleteIfValue(deletionKey(user.id), existing);
  }
  throw new Error('Too much contention on a deletion record');
}

type Acquired =
  | { kind: 'leased'; job: DeletionRecord & { lease: DeletionLease } }
  | { kind: 'busy'; retryAfterSeconds: number }
  | { kind: 'none' };

/** Takes the job's lease (and marks it as picked up now), unless another run holds it. */
async function acquireLease(
  kv: KeyValueStore,
  userId: string,
  now: () => number,
): Promise<Acquired> {
  for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
    const existing = await kv.get<DeletionRecord>(deletionKey(userId));
    if (!existing) return { kind: 'none' };
    if (existing.lease && existing.lease.expiresAt > now()) {
      const seconds = Math.ceil((existing.lease.expiresAt - now()) / 1000);
      return { kind: 'busy', retryAfterSeconds: Math.min(Math.max(seconds, 1), 60) };
    }
    const job = {
      ...existing,
      touchedAt: new Date(now()).toISOString(),
      runs: existing.runs + 1,
      lease: { owner: randomUUID(), expiresAt: now() + DELETION_LEASE_MS },
    };
    if (await kv.setIfValue(deletionKey(userId), existing, job)) return { kind: 'leased', job };
  }
  throw new Error('Too much contention on a deletion record');
}

/**
 * Does one bounded run of an account deletion and says whether it is done.
 * Safe to call again, and from several places at once, until it is:
 *  1. the user is marked deleting (no new publish or sign-in);
 *  2. nothing is removed while a publish that started before the mark may
 *     still be writing;
 *  3. posts go a batch at a time: ids of publishes that never reported back,
 *     then the index. For each, the record is read and must name this
 *     account; then page and body are deleted, the CDN copies invalidated,
 *     both objects confirmed gone, the record retired and the index entry
 *     removed;
 *  4. sessions, handle, user, and finally the deletion record.
 * Runs hold a lease on the job (see the top of this file); a run that finds
 * the job held by another answers "not done yet". A run that fails leaves
 * everything it had not finished in place and counts the failure on the
 * record.
 */
export async function continueDeletion(
  stores: AccountStores,
  userId: string,
  now: () => number,
  budget: DeletionBudget,
): Promise<DeletionResult> {
  const { kv } = stores;
  const acquired = await acquireLease(kv, userId, now);
  if (acquired.kind === 'none') return { done: true };
  if (acquired.kind === 'busy')
    return { done: false, retryAfterSeconds: acquired.retryAfterSeconds };
  const job = acquired.job;
  let removed = 0;
  /** The job as it is left for the next run: progress kept, lease released. */
  const released = (failedRuns: number): DeletionRecord => {
    const rest: DeletionRecord = { ...job, failedRuns, postsRemoved: job.postsRemoved + removed };
    delete rest.lease;
    return rest;
  };
  /** Before every step that deletes something: is the job still ours, with time to spare? */
  const holdLease = async () => {
    const current = await kv.get<DeletionRecord>(deletionKey(userId));
    if (
      current?.lease?.owner !== job.lease.owner ||
      current.lease.expiresAt - now() < LEASE_MARGIN_MS
    ) {
      throw new DeletionLeaseLostError();
    }
  };
  try {
    const result = await deletionRun(stores, job, now, budget, holdLease, (count) => {
      removed += count;
    });
    // Only the lease holder, and only the record exactly as it holds it.
    if (result.done) await kv.deleteIfValue(deletionKey(userId), job);
    else await kv.setIfValue(deletionKey(userId), job, released(0));
    return result;
  } catch (error) {
    if (error instanceof DeletionLeaseLostError) {
      // Another run has the job (or finished it): stop here, change nothing more.
      return (await deletionInProgress(kv, userId))
        ? { done: false, retryAfterSeconds: 1 }
        : { done: true };
    }
    await kv
      .setIfValue(deletionKey(userId), job, released(job.failedRuns + 1))
      .catch(() => undefined);
    throw error;
  }
}

async function deletionRun(
  stores: AccountStores,
  job: DeletionRecord,
  now: () => number,
  budget: DeletionBudget,
  holdLease: () => Promise<void>,
  onRemoved: (count: number) => void,
): Promise<DeletionResult> {
  const { kv } = stores;
  const userId = job.userId;
  const isThisAccount = (u: UserRecord) => u.createdAt === job.userCreatedAt;

  // 1. Mark the user. A later account with the same id is left alone.
  await holdLease();
  const user = await updateUser(kv, userId, (u) =>
    !isThisAccount(u) || u.status === 'deleting'
      ? undefined
      : { ...u, status: 'deleting', deletingSince: job.startedAt },
  );
  // The user record goes last, so without it only this job's record is left.
  if (!user || !isThisAccount(user)) return { done: true };

  // 2. Wait for writers that started before the mark.
  let wait = 0;
  for (const startedAt of Object.values(user.publishing ?? {})) {
    const age = now() - Date.parse(startedAt);
    if (age < PUBLISH_GRACE_MS) wait = Math.max(wait, PUBLISH_GRACE_MS - age);
  }
  if (wait > 0) return { done: false, retryAfterSeconds: Math.max(1, Math.ceil(wait / 1000)) };

  // 3. Posts. The first batch of a run always happens, so every run moves on.
  let left = budget.maxItems;
  let worked = false;
  const mayContinue = () => left > 0 && !(worked && budget.expired());
  // Posts this run could not finish (a record that changed under it): the
  // job is not done until a later run has.
  let unfinished = 0;
  const remove = async (ids: readonly string[]) => {
    const outcome = await removePosts(stores, job, ids, holdLease);
    onRemoved(outcome.removed);
    unfinished += outcome.unfinished.size;
    return outcome;
  };
  let stalled = Object.keys(user.publishing ?? {});
  while (stalled.length > 0) {
    if (!mayContinue()) return MORE;
    const ids = stalled.slice(0, Math.min(BATCH, left));
    stalled = stalled.slice(ids.length);
    const outcome = await remove(ids);
    await holdLease();
    await forgetPublishes(
      kv,
      userId,
      ids.filter((id) => !outcome.unfinished.has(id)),
    );
    left -= ids.length;
    worked = true;
  }
  const prefix = userPostsPrefix(userId);
  // Walks the index with a cursor: entries leave it as their posts go, and
  // an entry that must stay (another account's post under the same user id)
  // is passed over instead of being read again and again. Each run starts
  // from the beginning.
  let after: string | null = null;
  for (;;) {
    const page = await kv.listPage(prefix, { limit: Math.min(BATCH, Math.max(left, 1)), after });
    if (page.keys.length === 0) break;
    if (!mayContinue()) return MORE;
    await remove(page.keys.map((key) => key.slice(prefix.length)));
    left -= page.keys.length;
    worked = true;
    if (page.next === null) break;
    after = page.next;
  }
  if (unfinished > 0) return MORE;

  // 4. The account itself.
  for (;;) {
    if (!mayContinue()) return MORE;
    const count = Math.min(BATCH, left);
    await holdLease();
    if (await revokeSessions(stores, userId, count)) break;
    left -= count;
    worked = true;
  }
  await holdLease();
  for (const handle of new Set([job.handle, user.handle])) {
    const key = handleKey(job.provider, handle);
    const index = await kv.get<HandleRecord>(key);
    if (index?.userId === userId) await kv.deleteIfValue(key, index);
  }
  await holdLease();
  const current = await kv.get<UserRecord>(userKey(userId));
  if (current && isThisAccount(current)) {
    const removed = await changeAccountAnalytics(kv, current, 'delete', {
      write: { delete: userKey(userId), ifValue: current },
    });
    if (!removed) return MORE;
  }
  return { done: true };
}

/**
 * An opaque tag of one account generation, for the tombstones its deletion
 * writes. A hash, so no user id stays behind in a tombstone.
 */
function generationTag(job: DeletionRecord): string {
  return createHash('sha256')
    .update(`account-deletion\n${job.userId}\n${job.userCreatedAt}`)
    .digest('base64url')
    .slice(0, 22);
}

/**
 * What to do with one post id.
 *   claim     a record of this account (live or publishing): delete it
 *   leftover  no record any more (a tombstone), but this account provably
 *             had the id (its own tagged tombstone, or its index entry): its
 *             page and body may still be there and must go
 *   unowned   no record at all: reserve the id before anything else
 *   foreign   another author's record: only this account's stale entry goes
 *   keep      another generation of the account (same user id, later
 *             createdAt): nothing is touched
 *   drop      not provably this account's: forget it, touch no object
 */
type Plan =
  | { kind: 'claim'; claim: OwnedPost }
  | { kind: 'leftover' }
  | { kind: 'unowned' }
  | { kind: 'foreign' }
  | { kind: 'keep' }
  | { kind: 'drop' };

async function planPost(kv: KeyValueStore, job: DeletionRecord, id: string): Promise<Plan> {
  const userId = job.userId;
  const otherGeneration = (createdAt: string | undefined) =>
    createdAt !== undefined && createdAt !== job.userCreatedAt;
  const record = await readPostRecord(kv, id);
  if (record.kind === 'claim') {
    if (record.claim.post.authorId !== userId) return { kind: 'foreign' };
    if (otherGeneration(record.claim.post.authorCreatedAt)) return { kind: 'keep' };
    return { kind: 'claim', claim: record.claim };
  }
  if (record.kind === 'none') return { kind: 'unowned' };
  if (record.reservedBy === generationTag(job)) return { kind: 'leftover' };
  const entry = await kv.get<UserPostRecord>(userPostKey(userId, id));
  if (!entry) return { kind: 'drop' };
  return otherGeneration(entry.authorCreatedAt) ? { kind: 'keep' } : { kind: 'leftover' };
}

/**
 * Removes this account's posts among `ids`. A post's index entry is its
 * cleanup entry: it goes only after the page and the body are confirmed
 * gone, whatever happened to the record before (a tombstone never takes the
 * entry with it). S3 is touched only for ids this account provably owns:
 * an id with no record at all is reserved first (a tombstone created only
 * if absent), and if someone else claimed it meanwhile, it is theirs and is
 * left alone. Returns how many posts were removed and which ids could not
 * be finished in this run.
 */
async function removePosts(
  stores: AccountStores,
  job: DeletionRecord,
  ids: readonly string[],
  holdLease: () => Promise<void>,
): Promise<{ removed: number; unfinished: Set<string> }> {
  const { kv, blobs, cdn } = stores;
  const userId = job.userId;
  const tag = generationTag(job);
  // Proof of ownership, read now: this account's author id, and this
  // account's user record (not a later one with the same id). Ids are never
  // reused, so what is stored under an id this account claimed is its own.
  const plans = await mapLimit(ids, 5, (id) => planPost(kv, job, id));
  await holdLease();

  const unfinished = new Set<string>();
  const live: OwnedPost[] = [];
  const objectsOnly: string[] = [];
  const entryOnly: string[] = [];
  await mapLimit([...ids.entries()], 5, async ([index, id]) => {
    const plan = plans[index];
    switch (plan?.kind) {
      case 'leftover':
        objectsOnly.push(id);
        return;
      case 'unowned':
        // Ours from here on, or someone else's: never both.
        if (await reservePostId(kv, id, tag)) objectsOnly.push(id);
        else entryOnly.push(id);
        return;
      case 'claim':
        if (plan.claim.post.state !== 'publishing') {
          live.push(plan.claim);
        } else if (await withdrawPost(kv, plan.claim, tag)) {
          // Withdrawn first, so a publisher still at work sees its switch
          // to live fail and removes what it writes.
          objectsOnly.push(id);
        } else {
          unfinished.add(id);
        }
        return;
      case 'foreign':
      case 'drop':
        entryOnly.push(id);
        return;
      default:
        return;
    }
  });
  const targets = [...live.map((claim) => claim.post.id), ...objectsOnly];
  await mapLimit(targets, 5, async (id) => {
    await blobs.delete(pageKey(id));
    await blobs.delete(contentKey(id));
  });
  if (targets.length > 0) await cdn.invalidatePosts(targets);
  await mapLimit(targets, 5, async (id) => {
    if ((await blobs.get(pageKey(id))) || (await blobs.get(contentKey(id)))) {
      throw new Error('A post object is still there after deleting it');
    }
  });

  // Both objects are gone: now the record and the cleanup entry may go.
  await holdLease();
  await mapLimit(live, 5, (claim) => retirePost(kv, claim));
  await mapLimit(objectsOnly, 5, async (id) => {
    await kv.delete(userPostKey(userId, id));
    await kv.delete(publishingKey(id));
  });
  // Not ours: only this account's own stale entry goes, no object is touched.
  await mapLimit(entryOnly, 5, (id) => kv.delete(userPostKey(userId, id)));
  return { removed: targets.length, unfinished };
}

// The scheduled sweeper ------------------------------------------------------

export interface SweepOptions {
  /** Jobs looked at per sweep; when there are more, the next sweep looks at the next ones. */
  scanLimit?: number;
  /** Most posts (and then sessions) removed per job per sweep. */
  sliceItems?: number;
  /** Time one job may take per sweep before it has to report back. */
  sliceMs?: number;
  /** Time for the whole sweep, well under the Lambda timeout. */
  budgetMs?: number;
  /** A monotonic clock in milliseconds. */
  clock?: () => number;
  /**
   * Asked only when there are jobs, before any is touched. True means "not
   * now" (a migration is writing): the sweep changes nothing, not even its
   * cursor, and reports the jobs as deferred.
   */
  standDown?: () => Promise<boolean>;
}

export interface SweepResult {
  /** Jobs that finished in this sweep. */
  finished: number;
  /** Jobs that ran and have more to do (or are waiting for a publish to end). */
  pending: number;
  /** Jobs whose run threw. They stay and are tried again. */
  failed: number;
  /** Jobs this sweep had no time left for. */
  deferred: number;
  /** Age of the oldest job still open after this sweep, 0 when none is. */
  oldestOpenSeconds: number;
  /** Error class names of the failed runs (no messages: they could hold personal data). */
  failures: string[];
  /** Set when standDown said "not now". */
  stoodDown?: boolean;
}

export const SWEEP_DEFAULTS = {
  scanLimit: 100,
  sliceItems: 30,
  sliceMs: 2_500,
  budgetMs: 10_000,
} as const;

const SWEEP_CURSOR_KEY = 'sweeps/deletions';

interface SweepCursor {
  after: string;
}

/**
 * Moves every open deletion forward, fairly and within a fixed budget. Runs
 * on a schedule, so a deletion completes even if its owner never comes back
 * (their sessions may be gone).
 *
 * A sweep looks at a bounded window of jobs (the window moves on when there
 * are more), takes them least recently touched first, and gives each one
 * bounded slice. A job that fails or is not finished has been touched, so
 * next time it queues behind the others: a large or broken account cannot
 * starve the rest.
 */
export async function sweepDeletions(
  stores: AccountStores,
  now: () => number,
  options: SweepOptions = {},
): Promise<SweepResult> {
  const { kv } = stores;
  const settings = { ...SWEEP_DEFAULTS, ...options };
  const clock = options.clock ?? (() => performance.now());
  const deadline = clock() + settings.budgetMs;

  const cursor = await kv.get<SweepCursor>(SWEEP_CURSOR_KEY);
  let page = await kv.listPage(DELETIONS_PREFIX, {
    limit: settings.scanLimit,
    after: cursor?.after ?? null,
  });
  if (page.keys.length === 0 && cursor) {
    page = await kv.listPage(DELETIONS_PREFIX, { limit: settings.scanLimit });
  }
  if (page.keys.length > 0 && options.standDown && (await options.standDown())) {
    return {
      finished: 0,
      pending: 0,
      failed: 0,
      deferred: page.keys.length,
      oldestOpenSeconds: 0,
      failures: [],
      stoodDown: true,
    };
  }
  if (page.next) await kv.set<SweepCursor>(SWEEP_CURSOR_KEY, { after: page.next });
  else if (cursor) await kv.delete(SWEEP_CURSOR_KEY);

  const records = await mapLimit(page.keys, 8, (key) => kv.get<DeletionRecord>(key));
  const jobs = records
    .filter((record): record is DeletionRecord => record !== null)
    .sort((a, b) =>
      a.touchedAt === b.touchedAt
        ? a.userId < b.userId
          ? -1
          : 1
        : a.touchedAt < b.touchedAt
          ? -1
          : 1,
    );

  const result: SweepResult = {
    finished: 0,
    pending: 0,
    failed: 0,
    deferred: 0,
    oldestOpenSeconds: 0,
    failures: [],
  };
  let oldestOpen = Number.POSITIVE_INFINITY;
  for (const job of jobs) {
    let open = true;
    if (clock() >= deadline) {
      result.deferred += 1;
    } else {
      const sliceEnd = Math.min(deadline, clock() + settings.sliceMs);
      try {
        const outcome = await continueDeletion(stores, job.userId, now, {
          maxItems: settings.sliceItems,
          expired: () => clock() >= sliceEnd,
        });
        if (outcome.done) {
          result.finished += 1;
          open = false;
        } else {
          result.pending += 1;
        }
      } catch (error) {
        result.failed += 1;
        const name = error instanceof Error ? error.name : 'unknown';
        if (!result.failures.includes(name)) result.failures.push(name);
      }
    }
    if (open) oldestOpen = Math.min(oldestOpen, Date.parse(job.startedAt));
  }
  if (Number.isFinite(oldestOpen)) {
    result.oldestOpenSeconds = Math.max(0, Math.round((now() - oldestOpen) / 1000));
  }
  return result;
}

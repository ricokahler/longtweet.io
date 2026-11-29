import type { BlobStore, KeyValueStore } from './adapters/types';
import { revokeAllSessions } from './auth/sessions';
import type { CdnInvalidator } from './cdn';
import { ApiError } from './errors';
import { deletePost, getPost, listUserPosts, postRecordKey, userPostKey } from './posts/store';
import { contentKey, pageKey } from '../shared/constants';
import type { HandleRecord, PostRecord, UserRecord } from '../shared/types';

// Account lifecycle under concurrency.
//
// Every change to a user record is a compare-and-set, so two requests never
// overwrite each other's change. Account deletion first marks the user
// "deleting" (durably); after that no publish or sign-in can start. A publish
// registers itself on the user record before writing anything and checks
// again when it finishes; if the account started deleting meanwhile, the
// publish removes its own post. Deletion removes every listed post and every
// post still registered as in flight, and only finishes once in-flight
// publishes have ended or are older than PUBLISH_GRACE_MS (longer than the
// Lambda timeout, so the publisher is certainly gone). Every step is
// idempotent: if deletion fails halfway, the next call picks up where it
// stopped.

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

function withoutPublish(
  publishing: Record<string, string> | undefined,
  postId: string,
): Record<string, string> {
  return Object.fromEntries(Object.entries(publishing ?? {}).filter(([id]) => id !== postId));
}

async function forgetPublish(kv: KeyValueStore, userId: string, postId: string): Promise<void> {
  await updateUser(kv, userId, (u) => {
    if (!u.publishing?.[postId]) return undefined;
    return { ...u, publishing: withoutPublish(u.publishing, postId) };
  });
}

/** Unregisters a publish that failed before its post was stored. */
export async function abortPublish(
  kv: KeyValueStore,
  userId: string,
  postId: string,
): Promise<void> {
  await forgetPublish(kv, userId, postId);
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
      await deletePost(stores, post);
      await forgetPublish(stores.kv, userId, post.id);
      return 'rolled-back';
    }
    const next = {
      ...current.value,
      publishing: withoutPublish(current.value.publishing, post.id),
    };
    if (await stores.kv.setIfVersion(userKey(userId), next, current.version)) return 'published';
  }
  throw new Error('Too much contention on a user record');
}

export type DeletionResult = { done: true } | { done: false; retryAfterSeconds: number };

/**
 * A deletion in progress. It is written before anything is removed and
 * deleted last, so the work can always be finished from it alone: by the
 * account owner retrying, or by the scheduled sweeper after the sessions are
 * gone.
 */
export interface DeletionRecord {
  userId: string;
  provider: UserRecord['provider'];
  handle: string;
  startedAt: string;
}

/** One post that must be gone before the deletion can finish. */
export interface PostCleanupRecord {
  postId: string;
}

export const deletionKey = (userId: string) => `deletions/${userId}`;
export const DELETIONS_PREFIX = 'deletions/';
const cleanupPrefix = (userId: string) => `deletion-posts/${userId}/`;
const cleanupKey = (userId: string, postId: string) => `${cleanupPrefix(userId)}${postId}`;

/**
 * Deletes an account and everything in it. Safe to call again (and from the
 * sweeper) until it reports done:
 *  1. the user is marked deleting (no new publish or sign-in) and a deletion
 *     record is written;
 *  2. every post the user has, or is still publishing, gets a cleanup record;
 *  3. nothing is removed while a publish that started before step 1 may still
 *     be writing (younger than PUBLISH_GRACE_MS, which is longer than the
 *     Lambda timeout);
 *  4. for each cleanup record: page and body are deleted, the CDN copy is
 *     invalidated, both objects are confirmed gone, then the index entry and
 *     the post record go, and only then the cleanup record;
 *  5. sessions, handle, user and finally the deletion record.
 */
export async function deleteAccount(
  stores: AccountStores,
  userId: string,
  now: () => number,
): Promise<DeletionResult> {
  const marked = await updateUser(stores.kv, userId, (u) =>
    u.status === 'deleting'
      ? undefined
      : { ...u, status: 'deleting', deletingSince: new Date(now()).toISOString() },
  );
  if (marked) {
    await stores.kv.setIfAbsent<DeletionRecord>(deletionKey(userId), {
      userId,
      provider: marked.provider,
      handle: marked.handle,
      startedAt: marked.deletingSince ?? new Date(now()).toISOString(),
    });
  }
  const record = await stores.kv.get<DeletionRecord>(deletionKey(userId));
  if (!record) return { done: true };

  // 2. Everything that has to go, recorded before anything is removed.
  const user = await stores.kv.get<UserRecord>(userKey(userId));
  const postIds = new Set<string>(Object.keys(user?.publishing ?? {}));
  for (const post of await listUserPosts(stores.kv, userId)) postIds.add(post.id);
  for (const postId of postIds) {
    await stores.kv.setIfAbsent<PostCleanupRecord>(cleanupKey(userId, postId), { postId });
  }

  // 3. Wait for writers that started before the account was marked.
  let wait = 0;
  for (const startedAt of Object.values(user?.publishing ?? {})) {
    const age = now() - Date.parse(startedAt);
    if (age < PUBLISH_GRACE_MS) wait = Math.max(wait, PUBLISH_GRACE_MS - age);
  }
  if (wait > 0) return { done: false, retryAfterSeconds: Math.max(1, Math.ceil(wait / 1000)) };

  // 4. Remove each post, confirming its objects are gone before forgetting it.
  for (const key of await stores.kv.list(cleanupPrefix(userId))) {
    const postId = key.slice(cleanupPrefix(userId).length);
    await stores.blobs.delete(pageKey(postId));
    await stores.blobs.delete(contentKey(postId));
    await stores.cdn.invalidatePost(postId);
    if ((await stores.blobs.get(pageKey(postId))) || (await stores.blobs.get(contentKey(postId)))) {
      throw new Error('A post object is still there after deleting it');
    }
    await stores.kv.delete(userPostKey(userId, postId));
    const post = await getPost(stores.kv, postId);
    if (post?.authorId === userId) await stores.kv.delete(postRecordKey(postId));
    await stores.kv.delete(key);
  }

  // 5. The account itself, then the deletion record.
  await revokeAllSessions(stores, userId);
  const handle = handleKey(record.provider, record.handle);
  const index = await stores.kv.get<HandleRecord>(handle);
  if (index?.userId === userId) await stores.kv.delete(handle);
  await stores.kv.delete(userKey(userId));
  await stores.kv.delete(deletionKey(userId));
  return { done: true };
}

export interface SweepResult {
  finished: number;
  pending: number;
  failed: number;
}

/**
 * Finishes every deletion in progress. Runs on a schedule, so a deletion
 * completes even if its owner never comes back (their sessions may be gone).
 */
export async function sweepDeletions(
  stores: AccountStores,
  now: () => number,
): Promise<SweepResult> {
  const result: SweepResult = { finished: 0, pending: 0, failed: 0 };
  for (const key of await stores.kv.list(DELETIONS_PREFIX)) {
    const userId = key.slice(DELETIONS_PREFIX.length);
    try {
      const outcome = await deleteAccount(stores, userId, now);
      if (outcome.done) result.finished += 1;
      else result.pending += 1;
    } catch {
      result.failed += 1;
    }
  }
  return result;
}

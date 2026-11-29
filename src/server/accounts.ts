import type { BlobStore, KeyValueStore } from './adapters/types';
import { revokeAllSessions } from './auth/sessions';
import type { CdnInvalidator } from './cdn';
import { ApiError } from './errors';
import { deletePost, getPost, listUserPosts } from './posts/store';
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

/** Deletes an account and everything in it. Safe to call again until it reports done. */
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
  if (!marked) return { done: true };

  for (const post of await listUserPosts(stores.kv, userId)) {
    await deletePost(stores, post);
  }

  // Posts whose publish started but may not have reached the index yet.
  const user = (await stores.kv.get<UserRecord>(userKey(userId))) ?? marked;
  let youngest = 0;
  for (const [postId, startedAt] of Object.entries(user.publishing ?? {})) {
    const post = await getPost(stores.kv, postId);
    if (post?.authorId === userId) await deletePost(stores, post);
    const age = now() - Date.parse(startedAt);
    if (age < PUBLISH_GRACE_MS) youngest = Math.max(youngest, PUBLISH_GRACE_MS - age);
  }
  if (youngest > 0) {
    return { done: false, retryAfterSeconds: Math.max(1, Math.ceil(youngest / 1000)) };
  }

  await revokeAllSessions(stores, userId);
  const index = await stores.kv.get<HandleRecord>(handleKey(user.provider, user.handle));
  if (index?.userId === userId) await stores.kv.delete(handleKey(user.provider, user.handle));
  await stores.kv.delete(userKey(userId));
  return { done: true };
}

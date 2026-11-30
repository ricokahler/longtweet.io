import type { BlobStore, KeyValueStore } from '../adapters/types';
import { contentKey, pageKey, POST_CACHE_CONTROL } from '../../shared/constants';
import { postUrl, renderPostPage } from '../../shared/render/post-page';
import type { PostContent, PostRecord, PostSummary, UserPostRecord } from '../../shared/types';
import type { CdnInvalidator } from '../cdn';
import { changePostAnalytics } from '../admin/content';

// Reading and writing posts. publishPost is the one way a post gets stored,
// used by the API, the seed script and the migration of 2020 posts.
//
// Ownership. The record at posts/{id} says who a post belongs to. It is
// written first (put-if-absent) and, when the post is deleted, replaced by a
// tombstone instead of removed, so an id is never used twice: whatever is
// stored under an id was put there by the one publish that claimed it. That
// makes "read the record, see my author, then delete the page and body"
// safe, and it is the only way anything here deletes a page or a body:
//   - by the very publish that claimed the id (rolling back or withdrawn);
//   - deletePost and account deletion: after reading the record at delete
//     time and finding the expected author (readOwnedPost);
//   - the sweep, for a publish that died long ago (withdrawStalePublish).
// An id whose record is missing, a tombstone or someone else's is never
// touched on an author's behalf.
//
// State. A record is claimed as "publishing" and becomes "live" with a
// compare-and-set only after the body and the page are written. A publishing
// post is not listed, exported or deletable by its author. Account deletion
// and the sweep may withdraw it (the record becomes a tombstone); the
// publisher's switch to live then fails, and it removes what it wrote.
// Records without a state (written before states existed) are live.
//
// Order. The record is claimed before any object is written and retired only
// after both objects are gone; the index entry user-posts/{author}/{id} is
// written right after the claim and removed last. So while a page or body
// may exist, the record names its author and the index entry is there for
// the author (and for account deletion) to find it. A marker at
// publishing/{id} is written right after the claim and removed once the
// post is live, so the sweep can find publishes that died midway.

export const postRecordKey = (postId: string) => `posts/${postId}`;
export const userPostKey = (userId: string, postId: string) => `user-posts/${userId}/${postId}`;
export const userPostsPrefix = (userId: string) => `user-posts/${userId}/`;
export const PUBLISHING_PREFIX = 'publishing/';
export const publishingKey = (postId: string) => `${PUBLISHING_PREFIX}${postId}`;

/** A publish under way; removed when the post goes live. */
export interface PublishingMarker {
  authorId: string;
  startedAt: string;
}

/** A publish still "publishing" after this long has died: the sweep withdraws it. */
export const STALE_PUBLISH_MS = 5 * 60_000;

/**
 * What stays at posts/{id} after a post is deleted. Holds nothing about the
 * post. One written by account deletion carries an opaque tag of that
 * account generation (a hash, never the user id), so a later run of the
 * same deletion can tell its own reservations from anyone else's.
 */
export interface PostTombstone {
  deleted: true;
  reservedBy?: string;
}

type StoredPost = PostRecord | PostTombstone;

const TOMBSTONE: PostTombstone = { deleted: true };

function isClaim(stored: StoredPost | null | undefined): stored is PostRecord {
  return stored !== null && stored !== undefined && !('deleted' in stored);
}

function isLive(stored: StoredPost | null | undefined): stored is PostRecord {
  return isClaim(stored) && stored.state !== 'publishing';
}

/** The publish was withdrawn while it ran: what it wrote has been removed again. */
export class PublishWithdrawnError extends Error {
  constructor() {
    super('The post was withdrawn while it was being published');
    this.name = 'PublishWithdrawnError';
  }
}

export interface PostStores {
  kv: KeyValueStore;
  blobs: BlobStore;
}

export interface SiteInfo {
  siteUrl: string;
  siteName: string;
}

/**
 * Stores a post and its rendered page:
 *   1. posts/{id} record, state "publishing" (fails if the id is taken, or
 *      was ever used)
 *   2. publishing/{id} marker and the user-posts/{authorId}/{id} index entry
 *   3. content/{id}.json body (Markdown, or stored HTML for migrated posts)
 *   4. posts/{id} page
 *   5. the record switches to "live" (compare-and-set), the marker goes
 * If a step fails, what was written is removed again. If the post was
 * withdrawn meanwhile (step 5 fails), the body and page are removed and
 * PublishWithdrawnError is thrown. Returns the page HTML; created is false
 * when the id was already taken (nothing was written).
 */
export async function publishPost(
  stores: PostStores,
  site: SiteInfo,
  post: PostRecord,
  content: PostContent,
  options: { now?: () => number } = {},
): Promise<{ html: string; created: boolean }> {
  const now = options.now ?? Date.now;
  const html = renderPostPage({ post, content, siteUrl: site.siteUrl, siteName: site.siteName });
  const body = JSON.stringify(content);
  // Whatever state the caller passed, a new post starts as "publishing".
  const claim: PostRecord = {
    ...post,
    contentBytes: new TextEncoder().encode(body).length,
    state: 'publishing',
  };
  const created = await stores.kv.setIfAbsent<StoredPost>(postRecordKey(post.id), claim);
  if (!created) return { html, created: false };
  const marker: PublishingMarker = {
    authorId: post.authorId,
    startedAt: new Date(now()).toISOString(),
  };
  try {
    await stores.kv.set<PublishingMarker>(publishingKey(post.id), marker);
    await stores.kv.set<UserPostRecord>(userPostKey(post.authorId, post.id), {
      createdAt: post.createdAt,
      ...(post.authorCreatedAt === undefined ? {} : { authorCreatedAt: post.authorCreatedAt }),
    });
    await stores.blobs.put(contentKey(post.id), body, {
      contentType: 'application/json; charset=utf-8',
    });
    await stores.blobs.put(pageKey(post.id), html, {
      contentType: 'text/html; charset=utf-8',
      cacheControl: POST_CACHE_CONTROL,
    });
  } catch (error) {
    await rollBackPublish(stores, post).catch(() => undefined);
    throw error;
  }
  const live: PostRecord = { ...claim, state: 'live' };
  if (
    !(await changePostAnalytics(stores.kv, live, 'publish', {
      write: { put: postRecordKey(post.id), value: live, ifValue: claim },
    }))
  ) {
    // Withdrawn while we wrote (account deletion, or the sweep). The id was
    // ours, so what is stored under it is what we wrote: remove it.
    await stores.blobs.delete(pageKey(post.id));
    await stores.blobs.delete(contentKey(post.id));
    await stores.kv.deleteIfValue(publishingKey(post.id), marker);
    throw new PublishWithdrawnError();
  }
  // If this fails the sweep finds a live post behind the marker and only
  // removes the marker.
  await stores.kv.deleteIfValue(publishingKey(post.id), marker).catch(() => undefined);
  return { html, created: true };
}

/**
 * Undoes a publish. Only for the call whose publishPost created the record:
 * that claim is its proof that whatever is stored under the id is its own.
 * If a step fails, the record or the index entry stays, so the post can
 * still be found and deleted.
 */
export async function rollBackPublish(
  stores: PostStores & { cdn?: CdnInvalidator },
  post: Pick<PostRecord, 'id' | 'authorId'>,
): Promise<void> {
  await stores.blobs.delete(pageKey(post.id));
  await stores.cdn?.invalidatePosts([post.id]);
  await stores.blobs.delete(contentKey(post.id));
  const record = await stores.kv.get<StoredPost>(postRecordKey(post.id));
  if (isLive(record)) {
    await changePostAnalytics(stores.kv, record, 'rollback', {
      write: { put: postRecordKey(post.id), value: TOMBSTONE, ifValue: record },
    });
  } else if (isClaim(record)) {
    await stores.kv.setIfValue<StoredPost>(postRecordKey(post.id), record, TOMBSTONE);
  }
  await stores.kv.delete(userPostKey(post.authorId, post.id));
  await stores.kv.delete(publishingKey(post.id));
}

/** A claimed post record together with the version it was read at. */
export interface OwnedPost {
  post: PostRecord;
  version: string;
}

export interface OwnershipCheck {
  /** Also accept a post that is still publishing (account deletion withdraws it). */
  includePublishing?: boolean;
  /**
   * createdAt of the author's user record. A post that names a different
   * one belongs to another account with the same user id (someone who
   * deleted their account and signed in with X again) and is not ours.
   * Posts that do not carry it (migrated ones) match on the author id.
   */
  authorCreatedAt?: string;
}

/**
 * Proof of ownership, read now: the post's record, only if it is live (or,
 * when asked, publishing) and names this author. Null for a missing id, a
 * deleted one, or anyone else's.
 */
export async function readOwnedPost(
  kv: KeyValueStore,
  postId: string,
  authorId: string,
  check: OwnershipCheck = {},
): Promise<OwnedPost | null> {
  const stored = await kv.getVersioned<StoredPost>(postRecordKey(postId));
  if (!stored) return null;
  const value = stored.value;
  const post = check.includePublishing
    ? isClaim(value)
      ? value
      : null
    : isLive(value)
      ? value
      : null;
  if (!post || post.authorId !== authorId) return null;
  if (
    check.authorCreatedAt !== undefined &&
    post.authorCreatedAt !== undefined &&
    post.authorCreatedAt !== check.authorCreatedAt
  ) {
    return null;
  }
  return { post, version: stored.version };
}

/** What is stored under a post id right now. */
export type PostRecordState =
  | { kind: 'claim'; claim: OwnedPost }
  | { kind: 'tombstone'; reservedBy?: string }
  | { kind: 'none' };

export async function readPostRecord(kv: KeyValueStore, postId: string): Promise<PostRecordState> {
  const stored = await kv.getVersioned<StoredPost>(postRecordKey(postId));
  if (!stored) return { kind: 'none' };
  if (isClaim(stored.value)) {
    return { kind: 'claim', claim: { post: stored.value, version: stored.version } };
  }
  const { reservedBy } = stored.value;
  return reservedBy === undefined ? { kind: 'tombstone' } : { kind: 'tombstone', reservedBy };
}

/**
 * Takes an id that has no record yet out of circulation, for the account
 * generation `reservedBy`: a tombstone created only if nothing is there.
 * False when someone claimed (or retired) the id first: then it is theirs.
 */
export async function reservePostId(
  kv: KeyValueStore,
  postId: string,
  reservedBy: string,
): Promise<boolean> {
  return kv.setIfAbsent<StoredPost>(postRecordKey(postId), { deleted: true, reservedBy });
}

/** The post's record if it is claimed (live or publishing), by whoever; null for a tombstone or nothing. */
export async function readClaim(kv: KeyValueStore, postId: string): Promise<OwnedPost | null> {
  const stored = await kv.getVersioned<StoredPost>(postRecordKey(postId));
  if (!stored || !isClaim(stored.value)) return null;
  return { post: stored.value, version: stored.version };
}

/**
 * The last steps of deleting a post, once its page and body are gone: the
 * record becomes a tombstone (only if it is still the record that was read),
 * then the index entry goes.
 */
export async function retirePost(kv: KeyValueStore, owned: OwnedPost): Promise<void> {
  await changePostAnalytics(kv, owned.post, 'delete', {
    write: { put: postRecordKey(owned.post.id), value: TOMBSTONE, ifValue: owned.post },
  });
  await kv.delete(userPostKey(owned.post.authorId, owned.post.id));
}

/**
 * Withdraws a post for account deletion before its objects are deleted: the
 * record becomes a tombstone (if it is still the record that was read), so
 * a publisher still at work sees its switch to live fail and removes what it
 * writes. False when the record changed meanwhile.
 */
export async function withdrawPost(
  kv: KeyValueStore,
  owned: OwnedPost,
  reservedBy?: string,
): Promise<boolean> {
  const tombstone: PostTombstone =
    reservedBy === undefined ? TOMBSTONE : { deleted: true, reservedBy };
  return kv.setIfVersion<StoredPost>(postRecordKey(owned.post.id), tombstone, owned.version);
}

/**
 * Deletes everything a post left behind: the page (so the link stops
 * working), the CDN copy, the body, the record and the index entry. The
 * record is read again here and must be live and name `authorId`; otherwise
 * nothing is touched and the answer is false. A post that is still
 * publishing is not deletable yet.
 */
export async function deletePost(
  stores: PostStores & { cdn: CdnInvalidator },
  ref: Pick<PostRecord, 'id' | 'authorId'>,
): Promise<boolean> {
  const owned = await readOwnedPost(stores.kv, ref.id, ref.authorId);
  if (!owned) return false;
  await stores.blobs.delete(pageKey(ref.id));
  await stores.cdn.invalidatePosts([ref.id]);
  await stores.blobs.delete(contentKey(ref.id));
  await retirePost(stores.kv, owned);
  return true;
}

/** The post, or null when the id was never used, the post was deleted, or it is still publishing. */
export async function getPost(kv: KeyValueStore, postId: string): Promise<PostRecord | null> {
  const stored = await kv.get<StoredPost>(postRecordKey(postId));
  return isLive(stored) ? stored : null;
}

export interface StalePublishResult {
  /** Publishes withdrawn (their objects removed) in this pass. */
  withdrawn: number;
  /** Markers whose post had gone live or was already gone. */
  cleared: number;
  failed: number;
  failures: string[];
  /** Set when standDown said "not now". */
  stoodDown?: boolean;
}

/**
 * Finds publishes that died midway (still "publishing" after
 * STALE_PUBLISH_MS) and withdraws them: the record becomes a tombstone, then
 * the body and page go, the CDN copy is invalidated, the index entry and the
 * marker go. Bounded: looks at `limit` markers, starting after the cursor
 * the previous pass stored.
 */
export async function withdrawStalePublishes(
  stores: PostStores & { cdn: CdnInvalidator },
  now: () => number,
  options: {
    limit: number;
    onWithdrawn?: (authorId: string, postId: string) => Promise<void>;
    /** Asked only when there are markers, before anything is touched; true means "not now". */
    standDown?: () => Promise<boolean>;
  },
): Promise<StalePublishResult> {
  const { kv, blobs, cdn } = stores;
  const cursorKey = 'sweeps/publishing';
  const cursor = await kv.get<{ after: string }>(cursorKey);
  let page = await kv.listPage(PUBLISHING_PREFIX, {
    limit: options.limit,
    after: cursor?.after ?? null,
  });
  if (page.keys.length === 0 && cursor)
    page = await kv.listPage(PUBLISHING_PREFIX, { limit: options.limit });
  if (page.keys.length > 0 && options.standDown && (await options.standDown())) {
    return { withdrawn: 0, cleared: 0, failed: 0, failures: [], stoodDown: true };
  }
  if (page.next) await kv.set(cursorKey, { after: page.next });
  else if (cursor) await kv.delete(cursorKey);

  const result: StalePublishResult = { withdrawn: 0, cleared: 0, failed: 0, failures: [] };
  for (const key of page.keys) {
    try {
      const marker = await kv.get<PublishingMarker>(key);
      if (!marker || now() - Date.parse(marker.startedAt) < STALE_PUBLISH_MS) continue;
      const postId = key.slice(PUBLISHING_PREFIX.length);
      const stored = await kv.getVersioned<StoredPost>(postRecordKey(postId));
      if (stored && isLive(stored.value)) {
        // It went live; only the marker was left behind.
        await kv.deleteIfValue(key, marker);
        result.cleared += 1;
        continue;
      }
      if (stored && isClaim(stored.value)) {
        if (stored.value.authorId !== marker.authorId) {
          await kv.deleteIfValue(key, marker);
          result.cleared += 1;
          continue;
        }
        // Withdraw first, so a publisher that is somehow still at work
        // removes what it writes afterwards.
        if (
          !(await kv.setIfVersion<StoredPost>(postRecordKey(postId), TOMBSTONE, stored.version))
        ) {
          continue;
        }
      }
      // Tombstoned or never stored: the id was this publish's alone, so what
      // is stored under it is what that publish wrote.
      await blobs.delete(pageKey(postId));
      await blobs.delete(contentKey(postId));
      await cdn.invalidatePosts([postId]);
      if ((await blobs.get(pageKey(postId))) || (await blobs.get(contentKey(postId)))) {
        throw new Error('A post object is still there after deleting it');
      }
      await kv.delete(userPostKey(marker.authorId, postId));
      await options.onWithdrawn?.(marker.authorId, postId);
      await kv.deleteIfValue(key, marker);
      result.withdrawn += 1;
    } catch (error) {
      result.failed += 1;
      const name = error instanceof Error ? error.name : 'unknown';
      if (!result.failures.includes(name)) result.failures.push(name);
    }
  }
  return result;
}

export async function getPostContent(
  blobs: BlobStore,
  postId: string,
): Promise<PostContent | null> {
  const bytes = await blobs.get(contentKey(postId));
  if (!bytes) return null;
  return JSON.parse(new TextDecoder().decode(bytes)) as PostContent;
}

/** All of a user's posts, newest first. Reads the whole index: not for large time-boxed work. */
export async function listUserPosts(kv: KeyValueStore, userId: string): Promise<PostRecord[]> {
  const prefix = userPostsPrefix(userId);
  const keys = await kv.list(prefix);
  const records = await mapLimit(keys, 8, (key) => getPost(kv, key.slice(prefix.length)));
  return records
    .filter((post): post is PostRecord => post !== null && post.authorId === userId)
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
}

export function toSummary(post: PostRecord, siteUrl: string): PostSummary {
  return {
    id: post.id,
    title: post.title,
    excerpt: post.excerpt,
    lang: post.lang,
    createdAt: post.createdAt,
    url: postUrl(siteUrl, post.id),
  };
}

/**
 * Runs `fn` over `items`, at most `limit` at a time, results in order. If
 * one call fails, no new call starts, but the calls already running are
 * waited for (they may be writing) before the first error is thrown: when
 * this settles, nothing it started is still at work.
 */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const failure: { error?: unknown; failed: boolean } = { failed: false };
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (!failure.failed && next < items.length) {
      const index = next++;
      try {
        results[index] = await fn(items[index] as T);
      } catch (error) {
        if (!failure.failed) Object.assign(failure, { failed: true, error });
      }
    }
  });
  await Promise.allSettled(workers);
  if (failure.failed) throw failure.error;
  return results;
}

import type { BlobStore, KeyValueStore } from '../adapters/types';
import { contentKey, pageKey, POST_CACHE_CONTROL } from '../../shared/constants';
import { postUrl, renderPostPage } from '../../shared/render/post-page';
import type { PostContent, PostRecord, PostSummary, UserPostRecord } from '../../shared/types';
import type { CdnInvalidator } from '../cdn';

// Reading and writing posts. publishPost is the one way a post gets stored,
// used by the API, the seed script and the migration of 2020 posts.

export const postRecordKey = (postId: string) => `posts/${postId}`;
export const userPostKey = (userId: string, postId: string) => `user-posts/${userId}/${postId}`;
export const userPostsPrefix = (userId: string) => `user-posts/${userId}/`;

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
 *   1. posts/{id} record (fails if the id is taken)
 *   2. user-posts/{authorId}/{id} index entry
 *   3. content/{id}.json body (Markdown, or stored HTML for migrated posts)
 *   4. posts/{id} page, last, because writing it is what makes the post live
 * If a step fails, the earlier steps are rolled back. Returns the page HTML.
 */
export async function publishPost(
  stores: PostStores,
  site: SiteInfo,
  post: PostRecord,
  content: PostContent,
): Promise<{ html: string; created: boolean }> {
  const html = renderPostPage({ post, content, siteUrl: site.siteUrl, siteName: site.siteName });
  const body = JSON.stringify(content);
  const record: PostRecord = { ...post, contentBytes: new TextEncoder().encode(body).length };
  const created = await stores.kv.setIfAbsent<PostRecord>(postRecordKey(post.id), record);
  if (!created) return { html, created: false };
  try {
    await stores.kv.set<UserPostRecord>(userPostKey(post.authorId, post.id), {
      createdAt: post.createdAt,
    });
    await stores.blobs.put(contentKey(post.id), body, {
      contentType: 'application/json; charset=utf-8',
    });
    await stores.blobs.put(pageKey(post.id), html, {
      contentType: 'text/html; charset=utf-8',
      cacheControl: POST_CACHE_CONTROL,
    });
  } catch (error) {
    await removePostData(stores, post).catch(() => undefined);
    throw error;
  }
  return { html, created: true };
}

async function removePostData(stores: PostStores, post: PostRecord): Promise<void> {
  await stores.blobs.delete(pageKey(post.id));
  await stores.blobs.delete(contentKey(post.id));
  await stores.kv.delete(userPostKey(post.authorId, post.id));
  await stores.kv.delete(postRecordKey(post.id));
}

/**
 * Deletes everything a post left behind: the page (so the link stops
 * working), the CDN copy, the body, the index entry and the record.
 */
export async function deletePost(
  stores: PostStores & { cdn: CdnInvalidator },
  post: PostRecord,
): Promise<void> {
  await stores.blobs.delete(pageKey(post.id));
  await stores.cdn.invalidatePost(post.id);
  await stores.blobs.delete(contentKey(post.id));
  await stores.kv.delete(userPostKey(post.authorId, post.id));
  await stores.kv.delete(postRecordKey(post.id));
}

export async function getPost(kv: KeyValueStore, postId: string): Promise<PostRecord | null> {
  return kv.get<PostRecord>(postRecordKey(postId));
}

export async function getPostContent(
  blobs: BlobStore,
  postId: string,
): Promise<PostContent | null> {
  const bytes = await blobs.get(contentKey(postId));
  if (!bytes) return null;
  return JSON.parse(new TextDecoder().decode(bytes)) as PostContent;
}

/** All of a user's posts, newest first. */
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

export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index] as T);
    }
  });
  await Promise.all(workers);
  return results;
}

// Legacy posts to the new model: users (provider x, id x-<X user id>, handle
// from their newest post), post records with the detected language, content
// (sanitized legacy HTML plus Markdown) and the rebuilt page, with the checks
// that make the rebuilt page safe to serve at the old URL.

import { publishPost, PUBLISHING_PREFIX, type SiteInfo } from '../../../src/server/posts/store';
import type { BlobPutOptions, BlobStore, KeyValueStore } from '../../../src/server/adapters/types';
import { excerptFromHtml } from '../../../src/shared/render/text';
import { routeRequest } from '../../../src/shared/routing';
import type { LegacyPost } from '../legacy/parse';
import {
  attr,
  childrenOf,
  findAll,
  findFirst,
  hasClass,
  isElement,
  normalizeWhitespace,
  parseDocument,
  visibleText,
  type Node,
} from '../legacy/html';
import {
  articleToMarkdown,
  comparableText,
  comparableTextOfHtml,
  firstDifference,
  linksAndImages,
  markdownToHtml,
  prepareBody,
  type ImageRef,
} from './content';
import { detectLang, type DetectedLang } from './lang';
import { canonicalJson } from '../util/common';
import {
  LEGACY_SOURCE,
  pageKey,
  xUserId,
  type PostContent,
  type PostRecord,
  type UserRecord,
} from '../target/model';

/** One write the app would make, captured so the loader can compare it and journal it. */
export type PlannedOp =
  | { store: 'kv'; key: string; value: unknown; ifAbsent: boolean }
  | { store: 'blob'; key: string; body: Uint8Array; options?: BlobPutOptions };

export interface PostChecks {
  /** The new router serves /<id> as this post. */
  routed: boolean;
  /** The visible title (or its absence) is the same on both pages. */
  titleMatches: boolean;
  titleDifference?: { old: string; new: string };
  /** Visible text of the old article equals that of the rebuilt page's body. */
  textMatches: boolean;
  textDifference?: ReturnType<typeof firstDifference>;
  /** The Markdown, rendered by the new app, still shows the same text (for future edits). */
  markdownRoundTrip: boolean;
  markdownDifference?: ReturnType<typeof firstDifference>;
  /** The page carries <meta name="robots" content="noindex, nofollow">. */
  noindex: boolean;
  /** Link targets the sanitizer removed (the link text stays). */
  linksDropped: string[];
}

export interface TransformedPost {
  id: string;
  legacy: LegacyPost;
  record: PostRecord;
  content: PostContent;
  /** The rebuilt page, exactly as publishPost would store it. */
  page: string;
  ops: PlannedOp[];
  detectedLang: DetectedLang;
  images: ImageRef[];
  checks: PostChecks;
  /** Reasons the post must not be written; empty when it is safe. */
  blockers: string[];
}

/**
 * Runs the app's publishPost against stores that only record what it does.
 * The migration then writes those keys, in that order, with each key's final
 * value: the record as publishPost leaves it ("live"), not its "publishing"
 * claim. The publishing/{id} marker is left out: it tells the app's sweep
 * that a publish died midway, and the migration has its own journal for that
 * (load.ts claims and commits the record itself).
 */
export async function capturePublish(
  site: SiteInfo,
  post: PostRecord,
  content: PostContent,
): Promise<{ html: string; ops: PlannedOp[] }> {
  const ops: PlannedOp[] = [];
  const encoder = new TextEncoder();
  const unexpected = (what: string) => () =>
    Promise.reject(new Error(`publishPost called ${what} while capturing`));
  const isMarker = (key: string) => key.startsWith(PUBLISHING_PREFIX);
  const kvOp = (key: string) =>
    ops.find(
      (op): op is Extract<PlannedOp, { store: 'kv' }> => op.store === 'kv' && op.key === key,
    );
  const kv: KeyValueStore = {
    get: () => Promise.resolve(null),
    set: (key, value) => {
      if (!isMarker(key)) {
        ops.push({ store: 'kv', key, value: structuredClone(value), ifAbsent: false });
      }
      return Promise.resolve();
    },
    setIfAbsent: (key, value) => {
      ops.push({ store: 'kv', key, value: structuredClone(value), ifAbsent: true });
      return Promise.resolve(true);
    },
    // The switch from "publishing" to "live": the key keeps its place in the
    // order and takes the final value.
    setIfValue: (key, expected, value) => {
      const op = kvOp(key);
      if (!op || canonicalJson(op.value) !== canonicalJson(expected)) {
        return Promise.reject(
          new Error(`publishPost replaced ${key} unexpectedly while capturing`),
        );
      }
      op.value = structuredClone(value);
      return Promise.resolve(true);
    },
    deleteIfValue: (key) =>
      isMarker(key) ? Promise.resolve(true) : unexpected(`kv.deleteIfValue(${key})`)(),
    delete: unexpected('kv.delete'),
    list: () => Promise.resolve([]),
    listPage: () => Promise.resolve({ keys: [], next: null }),
    getVersioned: () => Promise.resolve(null),
    setIfVersion: unexpected('kv.setIfVersion'),
    take: unexpected('kv.take'),
    async transact(writes, checks = []) {
      const [transition, ...additional] = writes;
      // Capture the live record. Analytics depend on the target's data and
      // are backfilled after the migration, so they are outside this plan.
      if (
        !transition ||
        !('put' in transition) ||
        transition.put !== `posts/${post.id}` ||
        transition.ifValue === undefined ||
        checks.length ||
        additional.some((write) => !('put' in write) || !write.put.startsWith('analytics-'))
      ) {
        return unexpected('kv.transact')();
      }
      return (await kv.setIfValue(transition.put, transition.ifValue, transition.value))
        ? { ok: true }
        : { ok: false, index: 0, reason: 'op' };
    },
  };
  const blobs: BlobStore = {
    put: (key, body, options) => {
      ops.push({
        store: 'blob',
        key,
        body: typeof body === 'string' ? encoder.encode(body) : body,
        ...(options ? { options } : {}),
      });
      return Promise.resolve();
    },
    get: () => Promise.resolve(null),
    read: () => Promise.resolve(null),
    listVersions: () => Promise.resolve([]),
    delete: unexpected('blobs.delete'),
    write: unexpected('blobs.write'),
    writeVersion: unexpected('blobs.writeVersion'),
    deleteVersion: unexpected('blobs.deleteVersion'),
    putIfAbsent: unexpected('blobs.putIfAbsent'),
    deleteIfMatch: unexpected('blobs.deleteIfMatch'),
  };
  const { html, created } = await publishPost({ kv, blobs }, site, post, content);
  if (!created) throw new Error('publishPost did not create the post while capturing');
  return { html, ops };
}

export function hasNoindex(doc: Node): boolean {
  return findAll(
    doc,
    (el) => el.tagName === 'meta' && (attr(el, 'name') ?? '').toLowerCase() === 'robots',
  ).some((el) => {
    const v = (attr(el, 'content') ?? '')
      .toLowerCase()
      .split(',')
      .map((s) => s.trim());
    return v.includes('noindex') && v.includes('nofollow');
  });
}

/**
 * The renderer's layout: <main> holds the title <h1> (only when the post has
 * a title), the byline and then <article>, which holds the body alone.
 * Earlier layouts put the title and a byline paragraph (class "meta") at the
 * top of <article>; those are still recognized.
 */
function layoutOf(doc: Node): { main: Node | undefined; article: Node | undefined } {
  const main = findFirst(doc, (el) => el.tagName === 'main');
  const article = findFirst(main ?? doc, (el) => el.tagName === 'article');
  return { main, article };
}

/** The title heading of a rebuilt page, or null when the post has none. */
export function titleOfPage(doc: Node, hasTitle: boolean): string | null {
  if (!hasTitle) return null;
  const { main, article } = layoutOf(doc);
  for (const container of [main, article]) {
    const first = container ? childrenOf(container).find(isElement) : undefined;
    if (first?.tagName === 'h1') return visibleText(first);
  }
  return null;
}

/**
 * The post body inside a rebuilt page: the <article>. In an earlier layout,
 * without the title heading and the byline paragraph that came before the
 * body inside it.
 */
export function bodyOfPage(doc: Node, hasTitle: boolean): Node | undefined {
  const { main, article } = layoutOf(doc);
  if (!article) return undefined;
  if (main)
    return { nodeName: '#document-fragment', childNodes: childrenOf(article) } as unknown as Node;
  let skippedTitle = !hasTitle;
  let skippedMeta = false;
  const rest = childrenOf(article).filter((child) => {
    if (!isElement(child)) return true;
    if (!skippedTitle && child.tagName === 'h1') {
      skippedTitle = true;
      return false;
    }
    if (!skippedMeta && child.tagName === 'p' && hasClass(child, 'meta')) {
      skippedMeta = true;
      return false;
    }
    return true;
  });
  return { nodeName: '#document-fragment', childNodes: rest } as unknown as Node;
}

function droppedLinks(oldHtml: string, newHtml: string): string[] {
  const remaining = [...linksAndImages(newHtml).hrefs];
  const dropped: string[] = [];
  for (const href of linksAndImages(oldHtml).hrefs) {
    const i = remaining.indexOf(href);
    if (i === -1) dropped.push(href);
    else remaining.splice(i, 1);
  }
  return dropped;
}

export async function transformPost(legacy: LegacyPost, site: SiteInfo): Promise<TransformedPost> {
  const { html: bodyHtml, images } = prepareBody(legacy.articleHtml, legacy.id);
  const markdown = articleToMarkdown(bodyHtml);
  const legacyDoc = parseDocument(`<body>${legacy.articleHtml}</body>`) as unknown as Node;
  const plainText = visibleText(legacyDoc);
  const oldText = comparableText(legacyDoc, legacy.id);
  const detectedLang = detectLang(`${legacy.title ?? ''}\n${plainText}`, plainText);

  const record: PostRecord = {
    id: legacy.id,
    authorId: xUserId(legacy.authorXUserId),
    authorHandle: legacy.authorHandle,
    provider: 'x',
    title: legacy.title ?? '',
    lang: detectedLang.lang,
    langSource: 'detected',
    uiLocale: 'en',
    createdAt: legacy.createdAt,
    excerpt: excerptFromHtml(bodyHtml),
    source: LEGACY_SOURCE,
  };
  const content: PostContent = { markdown, bodyHtml };
  const blockers: string[] = [];

  // The old URL must reach this post through the new router, exactly.
  const route = routeRequest(`/${legacy.id}`);
  const routed =
    route.kind === 'post' && route.id === legacy.id && route.key === pageKey(legacy.id);
  if (!routed) {
    blockers.push(
      `the new router does not serve /${legacy.id} as this post (it routes to ${route.kind})`,
    );
  }

  let page = '';
  let ops: PlannedOp[] = [];
  try {
    ({ html: page, ops } = await capturePublish(site, record, content));
  } catch (err) {
    blockers.push(`render failed: ${(err as Error).message}`);
  }

  const doc = parseDocument(page) as unknown as Node;
  const body = page ? bodyOfPage(doc, record.title.trim() !== '') : undefined;
  const newText = body ? comparableText(body, legacy.id) : '';
  const textMatches = body !== undefined && newText === oldText;
  const roundTrip = comparableTextOfHtml(markdownToHtml(markdown), legacy.id);
  const noindex = hasNoindex(doc);
  const oldTitle = normalizeWhitespace(legacy.title ?? '');
  const newTitle = page
    ? normalizeWhitespace(titleOfPage(doc, record.title.trim() !== '') ?? '')
    : '';
  const titleMatches = page !== '' && oldTitle === newTitle;
  const checks: PostChecks = {
    routed,
    titleMatches,
    ...(titleMatches ? {} : { titleDifference: { old: oldTitle, new: newTitle } }),
    textMatches,
    ...(textMatches || !body ? {} : { textDifference: firstDifference(oldText, newText) }),
    markdownRoundTrip: roundTrip === oldText,
    ...(roundTrip === oldText ? {} : { markdownDifference: firstDifference(oldText, roundTrip) }),
    noindex,
    linksDropped: droppedLinks(legacy.articleHtml, bodyHtml),
  };
  if (page && !body) blockers.push('rebuilt page has no <article>');
  else if (page && !textMatches)
    blockers.push('visible text of the rebuilt page differs from the old article');
  if (page && !noindex)
    blockers.push('rebuilt page lacks <meta name="robots" content="noindex, nofollow">');
  if (page && !titleMatches) blockers.push('the rebuilt page shows a different title');

  return {
    id: legacy.id,
    legacy,
    record,
    content,
    page,
    ops,
    detectedLang,
    images,
    checks,
    blockers,
  };
}

export interface TransformedUser {
  record: UserRecord;
  postIds: string[];
  /** False when another user has a newer claim on the same handle. */
  ownsHandle: boolean;
}

export interface HandleConflict {
  handle: string;
  winner: string;
  losers: string[];
}

const byDateThenId = (a: AuthorFacts, b: AuthorFacts) =>
  a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : 1;

/**
 * One user per X user id: handle from their newest post, createdAt from
 * their first post. Handles get recycled on X; when two users' newest posts
 * use the same handle, the handle index goes to whoever used it last.
 */
export type AuthorFacts = Pick<LegacyPost, 'id' | 'authorXUserId' | 'authorHandle' | 'createdAt'>;

export function buildUsers(posts: readonly AuthorFacts[]): {
  users: TransformedUser[];
  handleConflicts: HandleConflict[];
} {
  const byAuthor = new Map<string, AuthorFacts[]>();
  for (const p of posts)
    byAuthor.set(p.authorXUserId, [...(byAuthor.get(p.authorXUserId) ?? []), p]);

  const users: (TransformedUser & { lastPostAt: string })[] = [];
  for (const [xId, list] of byAuthor) {
    const sorted = [...list].sort(byDateThenId);
    const first = sorted[0];
    const newest = sorted[sorted.length - 1];
    if (!first || !newest) continue;
    users.push({
      record: {
        id: xUserId(xId),
        provider: 'x',
        providerId: xId,
        handle: newest.authorHandle,
        createdAt: first.createdAt,
      },
      postIds: sorted.map((p) => p.id),
      ownsHandle: true,
      lastPostAt: newest.createdAt,
    });
  }
  users.sort((a, b) => (a.record.id < b.record.id ? -1 : 1));

  const byHandle = new Map<string, typeof users>();
  for (const u of users) {
    const h = u.record.handle.toLowerCase();
    byHandle.set(h, [...(byHandle.get(h) ?? []), u]);
  }
  const handleConflicts: HandleConflict[] = [];
  for (const [handle, group] of byHandle) {
    if (group.length < 2) continue;
    group.sort((a, b) => (a.lastPostAt > b.lastPostAt ? -1 : a.lastPostAt < b.lastPostAt ? 1 : 0));
    const [winner, ...losers] = group;
    if (!winner) continue;
    for (const loser of losers) loser.ownsHandle = false;
    handleConflicts.push({
      handle,
      winner: winner.record.id,
      losers: losers.map((u) => u.record.id),
    });
  }
  return {
    users: users.map((u) => ({ record: u.record, postIds: u.postIds, ownsHandle: u.ownsHandle })),
    handleConflicts,
  };
}

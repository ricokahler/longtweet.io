/**
 * Reads one legacy bucket object and decides what it is. Post pages become a
 * normalized LegacyPost; everything else is classified and reported, never
 * dropped. The page format is the one lambdas/create-post.tsx wrote:
 *
 *   <html lang="en"><![CDATA[{"summary": base64, "createdDate": ISO}]]><head>
 *   <title>, <meta name="author" content="<handle>">, ...
 *   <main> div#author-controls[data-user][data-post-id], h1.title (only when
 *   the post had a title), p.caption byline "by @handle, <date>", <article>
 *   holding the markdown-it output.
 *
 * Deployed pages differ a little from the code in git (the author controls
 * markup changed over time), so the parser relies only on those landmarks.
 */
import { decodeStoredBytes, isGzip, sha256 } from '../util/common';
import {
  attr,
  byTag,
  childrenOf,
  findAll,
  findFirst,
  hasClass,
  innerHtml,
  isElement,
  normalizeWhitespace,
  parseDocument,
  parseFragment,
  textContent,
  visibleText,
  type Element,
  type Node,
} from './html';

/** The id range the new router serves at /<id> (shortid output is 7 to 14 chars). */
export const ROUTE_ID_PATTERN = /^[A-Za-z0-9_-]{7,14}$/;

export interface LegacyPost {
  /** The S3 key, which is the URL path: longtweet.io/<id>. */
  id: string;
  /** data-post-id inside the page. Usually equal to id; copies of a post differ. */
  embeddedPostId: string | null;
  authorXUserId: string;
  authorHandle: string;
  title: string | null;
  createdAt: string;
  createdAtSource: 'metadata' | 'byline' | 's3-last-modified';
  /** innerHTML of <article>, exactly as stored. */
  articleHtml: string;
  /** Plain-text summary from the metadata block (title, or the first 100 chars). */
  summary: string;
  storedGzip: boolean;
  storedSha256: string;
}

export type ObjectKind =
  | 'post'
  | 'malformed-post'
  | 'spa-index'
  | 'site-file'
  | 'folder-marker'
  | 'nested-key'
  | 'unknown-html';

export interface ClassifiedObject {
  key: string;
  kind: ObjectKind;
  size: number;
  /** Why the object is not a post, or why a post could not be read. */
  reason?: string;
  warnings: string[];
  post?: LegacyPost;
}

export interface StoredObject {
  key: string;
  bytes: Uint8Array;
  lastModified?: string;
  contentType?: string;
}

/** True for keys that could be post ids: no folder and no file extension. */
export function looksLikePostKey(key: string): boolean {
  return key.length > 0 && !key.includes('/') && !key.includes('.');
}

const HTML_EXTENSIONS = /\.(html?|xhtml)$/i;

export function classifyObject(obj: StoredObject): ClassifiedObject {
  const { key } = obj;
  const base = { key, size: obj.bytes.length, warnings: [] as string[] };

  if (key.endsWith('/')) return { ...base, kind: 'folder-marker', reason: 'zero-byte folder placeholder key' };
  if (key.includes('/')) return { ...base, kind: 'nested-key', reason: 'not at the bucket root, so not a post URL' };

  const postLike = looksLikePostKey(key);
  if (!postLike && !HTML_EXTENSIONS.test(key)) {
    return { ...base, kind: 'site-file', reason: 'site asset (has a file extension)' };
  }

  let text: string;
  try {
    text = decodeStoredBytes(obj.bytes).toString('utf8');
  } catch (err) {
    return postLike
      ? { ...base, kind: 'malformed-post', reason: `stored gzip data is corrupt: ${(err as Error).message}` }
      : { ...base, kind: 'site-file', reason: 'HTML file with corrupt gzip data' };
  }
  if (text.includes('\u0000')) {
    return postLike
      ? { ...base, kind: 'malformed-post', reason: 'body is binary, not HTML' }
      : { ...base, kind: 'site-file', reason: 'binary file' };
  }

  const doc = parseDocument(text) as unknown as Node;
  const article = findFirst(doc, byTag('article'));
  const controls = findFirst(doc, (el) => attr(el, 'id') === 'author-controls');
  const meta = readMetadataBlock(doc);

  if (!article && !controls && !meta.found) {
    const spa =
      findFirst(doc, (el) => attr(el, 'id') === 'root') ||
      findFirst(doc, (el) => el.tagName === 'script' && /longtweet\.js$/.test(attr(el, 'src') ?? ''));
    if (spa) return { ...base, kind: 'spa-index', reason: 'single-page app shell, not a post' };
    if (postLike) {
      return {
        ...base,
        kind: 'malformed-post',
        reason: 'no post markup (no <article>, author controls or metadata block)',
      };
    }
    return { ...base, kind: 'unknown-html', reason: 'HTML page without post markup' };
  }

  return readPost(obj, doc, { article, controls, meta }, text.length);
}

interface MetadataBlock {
  found: boolean;
  summary?: string;
  createdDate?: string;
  error?: string;
}

/**
 * The page starts with `<![CDATA[{json}]]>` right after <html>. In HTML that
 * is a bogus comment, so the parser hands it over as a comment node.
 */
function readMetadataBlock(doc: Node): MetadataBlock {
  let data: string | undefined;
  const scan = (n: Node, depth: number) => {
    if (data !== undefined || depth > 3) return;
    for (const child of childrenOf(n)) {
      if (child.nodeName === '#comment') {
        const value = (child as unknown as { data: string }).data;
        if (value.startsWith('[CDATA[')) {
          data = value;
          return;
        }
      } else if (isElement(child) && (child.tagName === 'html' || child.tagName === 'head' || child.tagName === 'body')) {
        scan(child, depth + 1);
      }
    }
  };
  scan(doc, 0);
  if (data === undefined) return { found: false };
  const json = data.replace(/^\[CDATA\[/, '').replace(/\]\]$/, '');
  try {
    const value = JSON.parse(json) as { summary?: unknown; createdDate?: unknown };
    let summary: string | undefined;
    if (typeof value.summary === 'string') {
      summary = Buffer.from(value.summary, 'base64').toString('utf8');
    }
    return {
      found: true,
      summary,
      createdDate: typeof value.createdDate === 'string' ? value.createdDate : undefined,
    };
  } catch (err) {
    return { found: true, error: `metadata block is not JSON: ${(err as Error).message}` };
  }
}

function validIso(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const t = Date.parse(value);
  return Number.isNaN(t) ? undefined : new Date(t).toISOString();
}

function readPost(
  obj: StoredObject,
  doc: Node,
  found: { article?: Element; controls?: Element; meta: MetadataBlock },
  textLength: number,
): ClassifiedObject {
  const { key } = obj;
  const warnings: string[] = [];
  const problems: string[] = [];
  const { article, controls, meta } = found;
  const main = findFirst(doc, byTag('main')) ?? doc;

  if (!looksLikePostKey(key)) warnings.push(`key-has-extension: post page stored at ${key}`);
  if (!ROUTE_ID_PATTERN.test(key)) warnings.push('id-outside-route-pattern: not 7 to 14 chars of [A-Za-z0-9_-]');
  if (meta.error) warnings.push(meta.error);
  if (!article) problems.push('no <article> element');

  // Author id.
  const authorXUserId = controls ? (attr(controls, 'data-user') ?? '').trim() : '';
  if (!authorXUserId) problems.push('no author X user id (div#author-controls[data-user])');
  else if (!/^\d{1,20}$/.test(authorXUserId)) warnings.push(`author-id-not-numeric: ${authorXUserId}`);

  const embeddedPostId = controls ? (attr(controls, 'data-post-id') ?? null) : null;
  if (embeddedPostId !== null && embeddedPostId !== key) {
    warnings.push(`embedded-id-differs: the page says ${embeddedPostId}`);
  }

  // Handle: the byline link text "@handle"; the author meta tag is the fallback.
  const metaAuthor = findFirst(doc, (el) => el.tagName === 'meta' && attr(el, 'name') === 'author');
  const metaHandle = metaAuthor ? (attr(metaAuthor, 'content') ?? '').trim() : '';
  let bylineHandle = '';
  for (const p of findAll(main, (el) => el.tagName === 'p' && hasClass(el, 'caption'))) {
    const link = findFirst(p, (el) => el.tagName === 'a' && textContent(el).trim().startsWith('@'));
    if (link) {
      bylineHandle = textContent(link).trim().slice(1);
      break;
    }
  }
  const authorHandle = bylineHandle || metaHandle;
  if (!authorHandle) problems.push('no author handle (byline link or meta author)');
  else if (bylineHandle && metaHandle && bylineHandle !== metaHandle) {
    warnings.push(`handle-mismatch: byline @${bylineHandle}, meta author ${metaHandle}`);
  } else if (!bylineHandle) warnings.push('handle-from-meta: no byline link');

  // Title: the visible h1.title is authoritative; the page showed no title
  // without one. (<title> had quotes removed and a default for untitled posts,
  // so it is only used to warn about pages that disagree.)
  const h1 = findFirst(
    main,
    (el) => el.tagName === 'h1' && hasClass(el, 'title') && !insideArticle(el, article),
  );
  let title: string | null = h1 ? textContent(h1) : null;
  if (title !== null && title.trim() === '') title = null;
  if (title === null) {
    const titleEl = findFirst(doc, byTag('title'));
    const headTitle = titleEl ? normalizeWhitespace(textContent(titleEl)) : '';
    if (headTitle && headTitle !== `longtweet by @${authorHandle}`) {
      warnings.push('title-only-in-head: <title> has a title the page never showed; kept untitled');
    }
  }

  // Created date: metadata block, then the byline date, then S3 LastModified.
  let createdAt = validIso(meta.createdDate);
  let createdAtSource: LegacyPost['createdAtSource'] = 'metadata';
  if (!createdAt) {
    const span = findFirst(main, (el) => attr(el, 'id') === 'created-date');
    createdAt = span ? validIso(attr(span, 'data-created-data')) ?? validIso(textContent(span).trim()) : undefined;
    createdAtSource = 'byline';
    if (createdAt) warnings.push('created-from-byline: metadata block has no valid date');
  }
  if (!createdAt) {
    createdAt = validIso(obj.lastModified);
    createdAtSource = 's3-last-modified';
    if (createdAt) warnings.push('created-from-s3-last-modified: page has no valid date');
  }
  if (!createdAt) problems.push('no created date');

  if (problems.length > 0 || !article || !createdAt) {
    return {
      key,
      kind: 'malformed-post',
      size: obj.bytes.length,
      reason: problems.join('; '),
      warnings,
    };
  }

  const articleHtml = innerHtml(article);
  let summary: string;
  if (meta.summary !== undefined) {
    // The summary went through sanitize-html, so it can hold entities and tags.
    summary = normalizeWhitespace(textContent(parseFragment(meta.summary)));
  } else {
    summary = title ?? visibleText(article).slice(0, 100);
    warnings.push('summary-derived: metadata block has no summary');
  }
  if (textLength === 0) warnings.push('empty-body');

  return {
    key,
    kind: 'post',
    size: obj.bytes.length,
    warnings,
    post: {
      id: key,
      embeddedPostId,
      authorXUserId,
      authorHandle,
      title,
      createdAt,
      createdAtSource,
      articleHtml,
      summary,
      storedGzip: isGzip(obj.bytes),
      storedSha256: sha256(obj.bytes),
    },
  };
}

function insideArticle(el: Element, article: Element | undefined): boolean {
  if (!article) return false;
  let found = false;
  const check = (n: Node) => {
    if (found) return;
    if (n === el) found = true;
    else for (const c of childrenOf(n)) check(c);
  };
  check(article);
  return found;
}

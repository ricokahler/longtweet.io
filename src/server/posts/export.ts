import { strToU8, zipSync, type Zippable } from 'fflate';
import type { PostContent, PostRecord } from '../../shared/types';
import { DEFAULT_LOCALE, translate, type Locale } from '../../shared/i18n';
import { postUrl } from '../../shared/render/post-page';
import { getPost, getPostContent, mapLimit, userPostsPrefix, type PostStores } from './store';

// "Download all": a zip of Markdown files with a small YAML front matter.

function yamlString(value: string): string {
  // JSON strings are valid YAML double-quoted scalars.
  return JSON.stringify(value);
}

export function postToMarkdownFile(
  post: PostRecord,
  content: PostContent,
  siteUrl: string,
): string {
  const frontMatter = [
    '---',
    `title: ${yamlString(post.title)}`,
    `date: ${post.createdAt}`,
    `lang: ${yamlString(post.lang)}`,
    `url: ${yamlString(postUrl(siteUrl, post.id))}`,
    '---',
    '',
  ].join('\n');
  // Migrated posts may only have HTML; Markdown files may contain HTML.
  const body = content.markdown || content.bodyHtml || '';
  return `${frontMatter}\n${body.endsWith('\n') ? body : `${body}\n`}`;
}

export function exportFileName(post: PostRecord): string {
  return `${post.createdAt.slice(0, 10)}-${post.id}.md`;
}

export function buildExportZip(
  posts: Array<{ post: PostRecord; content: PostContent }>,
  siteUrl: string,
  now: Date,
  locale: Locale = DEFAULT_LOCALE,
): Uint8Array {
  const files: Zippable = {};
  for (const { post, content } of posts) {
    files[exportFileName(post)] = [
      strToU8(postToMarkdownFile(post, content, siteUrl)),
      { mtime: new Date(post.createdAt) },
    ];
  }
  if (posts.length === 0) {
    files['README.md'] = [strToU8(`${translate(locale, 'export.empty')}\n`), { mtime: now }];
  }
  return zipSync(files, { level: 6 });
}

/** Assumed body size for records written before contentBytes existed (a long post). */
export const UNKNOWN_CONTENT_BYTES = 1024 * 1024;

/** Index entries read at a time while collecting a part. */
const INDEX_PAGE = 20;

export interface ExportPartLimits {
  maxPosts: number;
  maxBytes: number;
  /** Asked after each page of the index; true ends the part with what it has. */
  expired: () => boolean;
}

export interface ExportPart {
  entries: Array<{ post: PostRecord; content: PostContent }>;
  /**
   * The last post id this part looked at: the next part starts after it.
   * Null when the index has been read to its end.
   */
  nextAfter: string | null;
}

/**
 * Collects one part of an export: the author's posts after the id `after`,
 * in index order (by post id), until the part holds maxPosts posts or about
 * maxBytes of content, the index ends, or time is up.
 *
 * The work is bounded: the index is read a page at a time, never as a whole,
 * and the first page of a part is always finished, so every part moves on.
 * Parts are stable: where one starts depends only on the id the previous
 * one ended at, so deleting posts between two parts cannot shift a boundary
 * and make a post fall between them. (A single post larger than maxBytes
 * still gets a part of its own.)
 */
export async function collectExportPart(
  stores: PostStores,
  userId: string,
  after: string | null,
  limits: ExportPartLimits,
): Promise<ExportPart> {
  const prefix = userPostsPrefix(userId);
  const entries: ExportPart['entries'] = [];
  let bytes = 0;
  let cursor = after;
  for (;;) {
    const page = await stores.kv.listPage(prefix, {
      limit: Math.min(INDEX_PAGE, limits.maxPosts - entries.length),
      after: cursor === null ? null : prefix + cursor,
    });
    const ids = page.keys.map((key) => key.slice(prefix.length));
    const records = await mapLimit(ids, 8, (id) => getPost(stores.kv, id));
    const chosen: PostRecord[] = [];
    let full = false;
    for (const [index, id] of ids.entries()) {
      const post = records[index];
      if (post && post.authorId === userId) {
        const size = post.contentBytes ?? UNKNOWN_CONTENT_BYTES;
        if (entries.length + chosen.length > 0 && bytes + size > limits.maxBytes) {
          full = true;
          break;
        }
        chosen.push(post);
        bytes += size;
      }
      cursor = id;
    }
    const contents = await mapLimit(chosen, 8, (post) => getPostContent(stores.blobs, post.id));
    for (const [index, post] of chosen.entries()) {
      // No body: a publish that has not finished, or a post deleted just now.
      const content = contents[index];
      if (content) entries.push({ post, content });
    }
    if (!full && page.next === null) return { entries, nextAfter: null };
    if (full || entries.length >= limits.maxPosts || limits.expired()) {
      return { entries, nextAfter: cursor };
    }
  }
}

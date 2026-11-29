import { strToU8, zipSync, type Zippable } from 'fflate';
import type { PostContent, PostRecord } from '../../shared/types';
import { DEFAULT_LOCALE, translate, type Locale } from '../../shared/i18n';
import { postUrl } from '../../shared/render/post-page';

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

export interface ExportPartLimits {
  maxPosts: number;
  maxBytes: number;
}

/**
 * Splits posts into export parts, oldest first, so part n is the same every
 * time it is asked for. A part holds at most maxPosts posts and about
 * maxBytes of content (a single larger post still gets its own part).
 */
export function planExportParts(posts: PostRecord[], limits: ExportPartLimits): PostRecord[][] {
  const ordered = [...posts].sort((a, b) =>
    a.createdAt === b.createdAt ? (a.id < b.id ? -1 : 1) : a.createdAt < b.createdAt ? -1 : 1,
  );
  const parts: PostRecord[][] = [];
  let current: PostRecord[] = [];
  let bytes = 0;
  for (const post of ordered) {
    const size = post.contentBytes ?? UNKNOWN_CONTENT_BYTES;
    if (
      current.length > 0 &&
      (current.length >= limits.maxPosts || bytes + size > limits.maxBytes)
    ) {
      parts.push(current);
      current = [];
      bytes = 0;
    }
    current.push(post);
    bytes += size;
  }
  if (current.length > 0) parts.push(current);
  return parts;
}

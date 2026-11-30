// Content of a legacy post in the new model: the stored article HTML,
// re-sanitized with a strict allowlist, for rendering; plus a Markdown
// conversion for export and future edits.

import sanitizeHtml from 'sanitize-html';
import TurndownService from 'turndown';
import { gfm } from 'turndown-plugin-gfm';
import { renderMarkdown } from '../../../src/shared/render/markdown';
import {
  attr,
  findAll,
  parseFragment,
  serialize,
  visibleText,
  type Element,
  type Node,
} from '../legacy/html';

/**
 * Exactly the tags markdown-it ('default' preset, html: false, linkify: true)
 * can produce, which is how every legacy post was rendered. A genuine post
 * loses nothing; anything else is stripped and its text kept.
 */
export const ALLOWED_TAGS = [
  'p',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'blockquote',
  'hr',
  'br',
  'ul',
  'ol',
  'li',
  'pre',
  'code',
  'em',
  'strong',
  's',
  'a',
  'img',
  'table',
  'thead',
  'tbody',
  'tr',
  'th',
  'td',
];

/** Same rel as links in new posts (src/shared/render/markdown.ts). */
export const LINK_REL = 'noopener nofollow ugc';

/** Added to every image that stays inline. */
export const IMAGE_ATTRIBUTES = {
  referrerpolicy: 'no-referrer',
  loading: 'lazy',
  decoding: 'async',
};

/** Hosts of the legacy site. Images there stay inline (served from legacy/ by the new stack). */
const SITE_HOSTS = new Set(['longtweet.io', 'www.longtweet.io']);

const ALIGN = { 'text-align': [/^(left|right|center)$/] };
// markdown-it only lets data: URLs through for these image types.
const DATA_IMAGE = /^data:image\/(gif|png|jpeg|webp);/i;

export const SANITIZE_OPTIONS: sanitizeHtml.IOptions = {
  allowedTags: ALLOWED_TAGS,
  allowedAttributes: {
    a: ['href', 'title', 'rel', 'class'],
    img: ['src', 'alt', 'title', ...Object.keys(IMAGE_ATTRIBUTES)],
    ol: ['start'],
    code: ['class'],
    th: ['style'],
    td: ['style'],
  },
  allowedClasses: { code: ['language-*'], a: ['img'] },
  allowedStyles: { th: ALIGN, td: ALIGN },
  allowedSchemes: ['http', 'https', 'mailto'],
  allowedSchemesByTag: { img: ['http', 'https', 'data'] },
  allowProtocolRelative: true,
  disallowedTagsMode: 'discard',
  transformTags: {
    a: (tagName, attribs) => ({ tagName, attribs: { ...attribs, rel: LINK_REL } }),
    img: (tagName, attribs) => {
      const next: Record<string, string> = { ...attribs, ...IMAGE_ATTRIBUTES };
      const src = next.src?.trim();
      if (src && /^data:/i.test(src) && !DATA_IMAGE.test(src)) delete next.src;
      return { tagName, attribs: next };
    },
  },
};

export type ImageKind = 'site' | 'data' | 'external';

export interface ImageRef {
  src: string;
  kind: ImageKind;
  /** For site images: the root-relative path the image is served at. */
  path?: string;
}

/** Where an image in a legacy post points, judged against the post's own URL. */
export function classifyImage(src: string, postId: string): ImageRef {
  const trimmed = src.trim();
  if (/^data:/i.test(trimmed)) return { src, kind: 'data' };
  try {
    const url = new URL(trimmed, `https://longtweet.io/${postId}`);
    if (SITE_HOSTS.has(url.hostname) && (url.protocol === 'https:' || url.protocol === 'http:')) {
      return { src, kind: 'site', path: `${url.pathname}${url.search}` };
    }
  } catch {
    // Not a URL at all; treated like any other outside link.
  }
  return { src, kind: 'external' };
}

/**
 * Prepares a legacy article for the new page, then sanitizes it:
 *   - images on the legacy site stay inline, at a root-relative path;
 *   - data: images stay inline (no request leaves the page);
 *   - every other image becomes a link labelled with its alt text, exactly
 *     like images in new posts, so a post page never loads from another site;
 *   - links get the same rel as links in new posts.
 */
export function prepareBody(
  articleHtml: string,
  postId: string,
): { html: string; images: ImageRef[] } {
  const root = parseFragment(articleHtml) as unknown as Node;
  const images: ImageRef[] = [];
  for (const img of findAll(root, (el) => el.tagName === 'img')) {
    const src = attr(img, 'src') ?? '';
    const ref = classifyImage(src, postId);
    images.push(ref);
    if (ref.kind === 'site' && ref.path) {
      setAttr(img, 'src', ref.path);
    } else if (ref.kind === 'external') {
      const label = imageText(attr(img, 'alt') ?? '', src, postId);
      const link = parseFragment(`<a class="img"></a>`).childNodes[0] as unknown as Element;
      setAttr(link, 'href', src);
      link.childNodes = [
        { nodeName: '#text', value: label, parentNode: link } as unknown as Element,
      ];
      replaceNode(img, link);
    }
  }
  return { html: sanitizeHtml(serialize(root as never), SANITIZE_OPTIONS), images };
}

function setAttr(el: Element, name: string, value: string) {
  const existing = el.attrs.find((a) => a.name === name);
  if (existing) existing.value = value;
  else el.attrs.push({ name, value });
}

function replaceNode(oldNode: Element, newNode: Element) {
  const parent = oldNode.parentNode as unknown as { childNodes: Node[] } | null;
  if (!parent) return;
  const index = parent.childNodes.indexOf(oldNode);
  (newNode as unknown as { parentNode: unknown }).parentNode = parent;
  parent.childNodes.splice(index, 1, newNode as unknown as Node);
}

let turndown: TurndownService | undefined;

function turndownService(): TurndownService {
  if (!turndown) {
    turndown = new TurndownService({
      headingStyle: 'atx',
      hr: '---',
      bulletListMarker: '-',
      codeBlockStyle: 'fenced',
      fence: '```',
      emDelimiter: '*',
      strongDelimiter: '**',
      linkStyle: 'inlined',
    });
    turndown.use(gfm);
    // The gfm plugin writes ~text~, which markdown-it does not read as strikethrough.
    turndown.addRule('strikethrough-double', {
      filter: ['del', 's'],
      replacement: (content) => `~~${content}~~`,
    });
  }
  return turndown;
}

export function articleToMarkdown(sanitizedHtml: string): string {
  return turndownService().turndown(sanitizedHtml).trim();
}

/** The new app's Markdown renderer, which future edits of a migrated post go through. */
export function markdownToHtml(markdown: string): string {
  return renderMarkdown(markdown);
}

/**
 * The one rule for what an image reads as, used for the link label of an
 * external image and for both sides of the text check: its alt text; with
 * no alt text, an external image reads as its URL (that is the link label),
 * and a site or data: image reads as nothing.
 */
export function imageText(alt: string, src: string, postId: string): string {
  if (alt) return alt;
  return classifyImage(src, postId).kind === 'external' ? src : '';
}

/**
 * The words a reader sees: visible text with whitespace collapsed, where
 * each image counts as `imageText`. An external image on the rebuilt page is
 * a link with that same text, so both pages read the same.
 */
export function comparableText(root: Node, postId: string): string {
  for (const img of findAll(root, (el) => el.tagName === 'img')) {
    replaceWithText(img, imageText(attr(img, 'alt') ?? '', attr(img, 'src') ?? '', postId));
  }
  return visibleText(root);
}

export function comparableTextOfHtml(html: string, postId: string): string {
  return comparableText(parseFragment(html), postId);
}

function replaceWithText(el: Element, text: string) {
  const parent = el.parentNode as unknown as { childNodes: Node[] } | null;
  if (!parent) return;
  const index = parent.childNodes.indexOf(el);
  const textNode = { nodeName: '#text', value: text, parentNode: parent } as unknown as Node;
  parent.childNodes.splice(index, 1, textNode);
}

export interface LinkSummary {
  hrefs: string[];
  images: string[];
}

export function linksAndImages(html: string): LinkSummary {
  const root = parseFragment(html) as unknown as Node;
  return {
    hrefs: findAll(root, (el) => el.tagName === 'a').map((a) => attr(a, 'href') ?? ''),
    images: findAll(root, (el) => el.tagName === 'img').map((img) => attr(img, 'src') ?? ''),
  };
}

/** First position where two strings differ, with a little context, for reports. */
export function firstDifference(
  a: string,
  b: string,
): { at: number; old: string; new: string } | null {
  if (a === b) return null;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const from = Math.max(0, i - 30);
  return { at: i, old: a.slice(from, i + 50), new: b.slice(from, i + 50) };
}

import { createTranslator, isLocale, DEFAULT_LOCALE, type Locale } from '../i18n';
import type { PostContent, PostRecord } from '../types';
import { renderMarkdown } from './markdown';
import { sanitizeBodyHtml } from './sanitize';
import { POST_CSS } from './post-css';
import { escapeHtml, textDirection } from './text';

// Renders a post into one complete, self-contained HTML document. This runs
// once, when the post is published (or re-rendered by a migration). The
// result is stored as-is and served by the CDN, so it must not depend on the
// current time or anything random: the same input always gives the same
// bytes.

/**
 * The page's only script: formats the date in the reader's locale and shows
 * the author controls when the reader is signed in as the author. It reads
 * the session the app keeps in localStorage (no cookies). Its CSP hash is
 * pinned below; the tests fail if the two drift apart.
 */
export const POST_SCRIPT =
  '(function(){var d=document,t=d.querySelector("time"),a=d.getElementById("lt-author");' +
  'try{t.textContent=new Intl.DateTimeFormat(navigator.languages,{dateStyle:"long"}).format(new Date(t.dateTime))}catch(e){}' +
  'try{var s=JSON.parse(localStorage.getItem("longtweet.session")||"null");' +
  'if(a&&s&&s.user&&s.user.id===a.getAttribute("data-author")&&Date.parse(s.expiresAt)>Date.now())a.hidden=false}catch(e){}})()';

export const POST_SCRIPT_HASH = 'sha256-0SXCAhCmECwOf0Odqc8GNCCnvWZWaNf0Vh8Th74riUM=';

/** The page CSP, delivered in a meta tag because S3 cannot send per-object headers. */
export const POST_CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  `script-src '${POST_SCRIPT_HASH}'`,
  "img-src 'self' data:",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

export const FAVICON_DATA_URI =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='7' fill='%231a56db'/%3E%3Cpath d='M9 7v18h8M19 7h8M23 7v18' stroke='%23fff' stroke-width='3.2' fill='none'/%3E%3C/svg%3E";

export interface RenderPostPageInput {
  post: PostRecord;
  content: PostContent;
  /** Public origin of the site, without a trailing slash. */
  siteUrl: string;
  siteName: string;
}

export function postUrl(siteUrl: string, postId: string): string {
  return `${siteUrl.replace(/\/+$/, '')}/${postId}`;
}

/**
 * The post body as HTML: rendered Markdown, or for migrated posts the stored
 * HTML, which is sanitized again here with a strict allowlist.
 */
export function renderPostBody(content: PostContent): string {
  return content.bodyHtml !== undefined
    ? sanitizeBodyHtml(content.bodyHtml)
    : renderMarkdown(content.markdown);
}

export function renderPostPage({ post, content, siteUrl, siteName }: RenderPostPageInput): string {
  const locale: Locale = isLocale(post.uiLocale) ? post.uiLocale : DEFAULT_LOCALE;
  const t = createTranslator(locale);
  const url = postUrl(siteUrl, post.id);
  const handle = post.authorHandle;
  const title = post.title.trim();
  const pageTitle = title || t('post.untitled', { handle });
  const description = post.excerpt;
  const createdAt = new Date(post.createdAt);
  const iso = createdAt.toISOString();
  const day = iso.slice(0, 10);
  const lang = escapeHtml(post.lang);
  const chromeLang = locale === post.lang ? '' : ` lang="${escapeHtml(locale)}"`;

  const byline =
    post.provider === 'x'
      ? `<a href="https://x.com/${encodeURIComponent(handle)}" rel="noopener nofollow ugc">@${escapeHtml(handle)}</a>`
      : `<span>@${escapeHtml(handle)}</span>`;

  const shareText = title || pageTitle;
  const shareX = `https://x.com/intent/post?text=${encodeURIComponent(shareText)}&url=${encodeURIComponent(url)}`;
  const shareBluesky = `https://bsky.app/intent/compose?text=${encodeURIComponent(`${shareText} ${url}`)}`;

  const meta = (name: string, value: string) =>
    `<meta name="${name}" content="${escapeHtml(value)}">`;
  const og = (property: string, value: string) =>
    `<meta property="${property}" content="${escapeHtml(value)}">`;

  return [
    `<!doctype html><html lang="${lang}" dir="${textDirection(post.lang)}"><head><meta charset="utf-8">`,
    `<meta http-equiv="Content-Security-Policy" content="${POST_CSP}">`,
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    '<meta name="robots" content="noindex, nofollow">',
    '<meta name="referrer" content="no-referrer">',
    `<title>${escapeHtml(pageTitle)}</title>`,
    meta('description', description),
    meta('author', `@${handle}`),
    og('og:type', 'article'),
    og('og:site_name', siteName),
    og('og:title', pageTitle),
    og('og:description', description),
    og('og:url', url),
    og('article:published_time', iso),
    meta('twitter:card', 'summary'),
    meta('twitter:title', pageTitle),
    meta('twitter:description', description),
    `<link rel="icon" href="${FAVICON_DATA_URI}">`,
    `<style>${POST_CSS}</style></head><body><main><article>`,
    title ? `<h1>${escapeHtml(title)}</h1>` : '',
    `<p class="meta">${byline} · <time datetime="${iso}">${day}</time></p>`,
    renderPostBody(content),
    `</article><aside class="author" id="lt-author" data-author="${escapeHtml(post.authorId)}"${chromeLang} hidden>`,
    `<p>${escapeHtml(t('post.yours'))}</p>`,
    `<a class="danger" href="/posts?delete=${encodeURIComponent(post.id)}">${escapeHtml(t('post.delete'))}</a>`,
    `<a href="${escapeHtml(shareX)}" target="_blank" rel="noopener noreferrer">${escapeHtml(t('post.shareX'))}</a>`,
    `<a href="${escapeHtml(shareBluesky)}" target="_blank" rel="noopener noreferrer">${escapeHtml(t('post.shareBluesky'))}</a>`,
    `</aside></main><footer${chromeLang}><a href="/">${escapeHtml(t('post.writtenOn', { siteName }))}</a></footer>`,
    `<script>${POST_SCRIPT}</script></body></html>`,
  ].join('');
}

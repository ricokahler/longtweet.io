import {
  createTranslator,
  matchLocale,
  type Locale,
  type MessageKey,
  type Translate,
} from '../i18n';
import type { PostContent, PostRecord } from '../types';
import { renderMarkdown } from './markdown';
import { sanitizeBodyHtml } from './sanitize';
import { POST_CSS } from './post-css';
import { escapeHtml, textDirection } from './text';

// Renders a post into one complete, self-contained HTML document (see
// design/DESIGN.md, "Post page"). This runs once, when the post is published
// (or re-rendered by a migration). The result is stored as-is and served by
// the CDN, so it must not depend on the current time or anything random: the
// same input always gives the same bytes.
//
// Optional tags (head, body, the closing html) are left out on purpose. That
// is valid HTML and every byte here is paid by every reader.

/** Where the author controls live. Only the post's signed-in author loads it. */
export const AUTHOR_SCRIPT_PATH = '/author.js';

/**
 * The page's only inline script. Readers run it and nothing happens. When
 * the session the app keeps in localStorage (no cookies) belongs to this
 * post's author, it loads the author controls. Its CSP hash is pinned below;
 * the tests fail if the two drift apart.
 */
export const POST_SCRIPT =
  'try{var s=JSON.parse(localStorage["longtweet.session"]);' +
  's.user.id===document.querySelector("main").dataset.author&&Date.parse(s.expiresAt)>Date.now()&&' +
  `import("${AUTHOR_SCRIPT_PATH}")}catch(e){}`;

export const POST_SCRIPT_HASH = 'sha256-hDWmUt7YeHXyR0cRD0QPi6TTIiljnMJjbUyeZ+Mvmo4=';

/**
 * The page CSP, delivered in a meta tag because S3 cannot send per-object
 * headers. 'self' lets the author's browser load /author.js and call the API
 * to delete the post; nothing on the page itself can add a script.
 */
export const POST_CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  `script-src '${POST_SCRIPT_HASH}' 'self'`,
  "connect-src 'self'",
  "img-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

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

/**
 * The language of the few fixed words on a post page: the post's own
 * language when it is one of the interface languages, English otherwise.
 */
export function postChromeLocale(lang: string): Locale {
  return matchLocale([lang]);
}

function primaryLanguage(tag: string): string {
  return tag.toLowerCase().split('-')[0] ?? '';
}

/** A message with its {placeholders} filled with HTML. The message itself is escaped. */
export function translateHtml(t: Translate, key: MessageKey, html: Record<string, string>): string {
  return escapeHtml(t(key)).replace(/\{(\w+)\}/g, (match, name: string) => html[name] ?? match);
}

/**
 * The publish date written out in the post's language, in UTC. A language
 * the runtime has no data for (Intl would quietly use the host's default
 * locale) gets the language of the fixed words instead, so the page never
 * depends on the machine that rendered it.
 */
export function formatPostDate(lang: string, fallback: Locale, iso: string): string {
  const options: Intl.DateTimeFormatOptions = { dateStyle: 'long', timeZone: 'UTC' };
  let locale: string = fallback;
  try {
    if (Intl.DateTimeFormat.supportedLocalesOf([lang]).length > 0) locale = lang;
  } catch {
    // Not a valid tag: use the fallback.
  }
  return new Intl.DateTimeFormat(locale, options).format(new Date(iso));
}

/**
 * The byline. X accounts: "By @handle on X", linked to the profile, because
 * X confirmed the name. Local accounts: the plain username, no @ and no
 * link, so a local account can never pass for a confirmed X account.
 */
export function bylineHtml(
  t: Translate,
  post: Pick<PostRecord, 'provider' | 'authorHandle'>,
  dateHtml: string,
): string {
  const handle = post.authorHandle;
  if (post.provider === 'x') {
    const link = `<a href="https://x.com/${encodeURIComponent(handle)}" rel="nofollow ugc">@${escapeHtml(handle)}</a>`;
    return translateHtml(t, 'post.byX', { handle: link, date: dateHtml });
  }
  return translateHtml(t, 'post.byLocal', { handle: escapeHtml(handle), date: dateHtml });
}

export function renderPostPage({ post, content, siteUrl, siteName }: RenderPostPageInput): string {
  const locale = postChromeLocale(post.lang);
  const t = createTranslator(locale);
  const url = postUrl(siteUrl, post.id);
  const handle = post.authorHandle;
  const title = post.title.trim();
  const pageTitle =
    title || t(post.provider === 'x' ? 'post.untitledX' : 'post.untitledLocal', { handle });
  const iso = new Date(post.createdAt).toISOString();
  // The fixed words get their own lang only when they are in another
  // language (and run left to right, inside a right-to-left post).
  const dir = textDirection(post.lang);
  const sameLanguage = primaryLanguage(locale) === primaryLanguage(post.lang);
  const chromeLang = sameLanguage ? '' : ` lang="${locale}"${dir === 'rtl' ? ' dir="ltr"' : ''}`;
  const dateLang = sameLanguage ? '' : ` lang="${escapeHtml(post.lang)}"`;
  const date = `<time datetime="${iso}"${dateLang}>${escapeHtml(formatPostDate(post.lang, locale, iso))}</time>`;
  const share = encodeURIComponent(url);
  const meta = (attributes: string, value: string) =>
    `<meta ${attributes} content="${escapeHtml(value)}">`;

  return [
    `<!doctype html><html lang="${escapeHtml(post.lang)}" dir="${dir}"><meta charset="utf-8">`,
    `<meta http-equiv="Content-Security-Policy" content="${POST_CSP}">`,
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    '<meta name="robots" content="noindex, nofollow">',
    '<meta name="referrer" content="no-referrer">',
    `<title>${escapeHtml(pageTitle)}</title>`,
    // One tag serves both readers of the description.
    meta('name="description" property="og:description"', post.excerpt),
    meta('property="og:type"', 'article'),
    meta('property="og:site_name"', siteName),
    meta('property="og:title"', pageTitle),
    meta('property="og:url"', url),
    meta('property="article:published_time"', iso),
    meta('name="twitter:card"', 'summary'),
    '<link rel="icon" href="/favicon.svg">',
    `<style>${POST_CSS}</style>`,
    `<header${chromeLang}><a class="w" href="/" aria-label="${escapeHtml(siteName)}"><b>¶</b> ${escapeHtml(siteName)}</a>`,
    `<a class="b" href="/compose">${escapeHtml(t('post.write'))}</a></header>`,
    `<main data-author="${escapeHtml(post.authorId)}">`,
    title ? `<h1>${escapeHtml(title)}</h1>` : '',
    `<p class="by"${chromeLang}>${bylineHtml(t, post, date)}</p>`,
    `<article>${renderPostBody(content)}</article></main>`,
    `<footer${chromeLang}><p class="s">`,
    `<a class="b" href="https://x.com/intent/post?url=${share}">${escapeHtml(t('post.shareX'))}</a>`,
    `<a class="b" href="https://bsky.app/intent/compose?text=${share}">${escapeHtml(t('post.shareBluesky'))}</a></p>`,
    `<p>${escapeHtml(t('post.published', { siteName }))}</p>`,
    `<p><a href="/about">${escapeHtml(t('footer.about'))}</a><a href="/privacy">${escapeHtml(t('footer.privacy'))}</a></p></footer>`,
    `<script>${POST_SCRIPT}</script>`,
  ].join('');
}

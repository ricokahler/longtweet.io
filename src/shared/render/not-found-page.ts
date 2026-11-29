import { LOCALES, createTranslator, type Locale } from '../i18n';
import { escapeHtml } from './text';
import { postCss } from './post-css';
import { FAVICON_DATA_URI } from './post-page';

// The 404 page, built once into app/404.html. CloudFront serves it for
// unknown paths and deleted posts, so it cannot pick a language per request.
// It shows the message in every supported language instead, with no script.
// It uses the post page's stylesheet: same paper, same column.

export const NOT_FOUND_CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  'img-src data:',
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

// The other languages sit under a hairline, a step smaller.
const EXTRA_CSS =
  'section+section{border-block-start:1px solid var(--rule);margin-block-start:2rem}';

export function renderNotFoundPage(siteName: string): string {
  const sections = LOCALES.map((locale: Locale, index) => {
    const t = createTranslator(locale);
    const heading = index === 0 ? 'h1' : 'h2';
    return (
      `<section lang="${locale}"><${heading}>${escapeHtml(t('notFound.title'))}</${heading}>` +
      `<p>${escapeHtml(t('notFound.body'))}</p>` +
      `<p><a class="b" href="/">${escapeHtml(t('notFound.home'))}</a></p></section>`
    );
  }).join('');
  return [
    '<!doctype html><html lang="en" dir="ltr"><meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${NOT_FOUND_CSP}">`,
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    '<meta name="robots" content="noindex, nofollow">',
    '<meta name="referrer" content="no-referrer">',
    `<title>404 | ${escapeHtml(siteName)}</title>`,
    `<link rel="icon" href="${FAVICON_DATA_URI}">`,
    `<style>${postCss(sections)}${EXTRA_CSS}</style>`,
    `<header><a class="w" href="/" aria-label="${escapeHtml(siteName)}"><b>¶</b> ${escapeHtml(siteName)}</a></header>`,
    `<main>${sections}</main>`,
  ].join('');
}

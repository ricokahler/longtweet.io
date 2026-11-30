import { LOCALES, createTranslator, type Locale } from '../i18n';
import { escapeHtml } from './text';
import { FAVICON_DATA_URI } from './post-page';
import { POST_CSS } from './post-css';

// The 404 page, built once into app/404.html. CloudFront serves it for
// unknown paths and deleted posts, so it cannot pick a language per request.
// It shows the message in every supported language instead, with no script.

export const NOT_FOUND_CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  "img-src 'self' data:",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

export function renderNotFoundPage(siteName: string): string {
  const sections = LOCALES.map((locale: Locale) => {
    const t = createTranslator(locale);
    return (
      `<section lang="${locale}"><h1>${escapeHtml(t('notFound.title'))}</h1>` +
      `<p>${escapeHtml(t('notFound.body'))} <a href="/">${escapeHtml(t('common.backHome'))}</a></p></section>`
    );
  }).join('');
  return [
    '<!doctype html><html lang="en" dir="ltr"><head><meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${NOT_FOUND_CSP}">`,
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    '<meta name="robots" content="noindex, nofollow">',
    '<meta name="referrer" content="no-referrer">',
    `<title>404 | ${escapeHtml(siteName)}</title>`,
    `<link rel="icon" href="${FAVICON_DATA_URI}">`,
    `<style>${POST_CSS}section+section{margin-top:2rem}section+section h1{font-size:1.4rem}</style>`,
    `</head><body><main>${sections}</main><footer><a href="/">${escapeHtml(siteName)}</a></footer></body></html>`,
  ].join('');
}

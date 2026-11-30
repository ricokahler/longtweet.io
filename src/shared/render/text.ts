// Small, dependency-free text helpers used by the renderer.

const ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/** Escapes text for use in HTML element content and quoted attribute values. */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ESCAPES[c] ?? c);
}

/**
 * Escapes text for element content only (never an attribute value): & < and
 * > are all that can change its meaning there, so quotes and apostrophes
 * stay one byte instead of five or six. Not for <script> or <style>, which
 * the renderer never fills with user text.
 */
export function escapeText(value: string): string {
  return value.replace(/[&<>]/g, (c) => ESCAPES[c] ?? c);
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const code = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    if (entity.startsWith('#')) {
      const code = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return ENTITIES[entity.toLowerCase()] ?? match;
  });
}

/** Plain text from (trusted, renderer-produced) HTML, whitespace collapsed. */
export function htmlToText(html: string): string {
  const withoutTags = html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/(p|h[1-6]|li|blockquote|pre|tr|div)>/gi, ' ')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]*>/g, '');
  return decodeEntities(withoutTags).replace(/\s+/g, ' ').trim();
}

/** Shortens text to at most `max` characters on a word boundary, adding "…". */
export function truncate(text: string, max: number): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  const cut = chars.slice(0, max - 1).join('');
  const lastSpace = cut.lastIndexOf(' ');
  const base = lastSpace > max * 0.6 ? cut.slice(0, lastSpace) : cut;
  return `${base.trimEnd()}…`;
}

/**
 * Shortens text for an HTML attribute so that, once escaped, it is at most
 * `maxBytes` bytes of UTF-8 and the text at most `maxChars` characters, on a
 * word boundary where there is one, with "…" when cut. Returns the escaped
 * value. Escaping can grow text a lot (a quote becomes six bytes), so the
 * cap is checked on what is actually written.
 */
export function truncateEscaped(text: string, maxChars: number, maxBytes: number): string {
  const encoder = new TextEncoder();
  const escaped = (value: string) => escapeHtml(value);
  const fits = (value: string) => encoder.encode(escaped(value)).length <= maxBytes;
  const length = Array.from(text).length;
  if (length <= maxChars && fits(text)) return escaped(text);
  // The longest cut that fits. A longer cut never takes fewer bytes, so
  // the search can halve.
  let low = 1;
  let high = Math.min(length, maxChars);
  let best = '';
  while (low <= high) {
    const middle = (low + high) >> 1;
    const candidate = truncate(text, middle);
    if (fits(candidate)) {
      best = candidate;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return escaped(best);
}

export const EXCERPT_LENGTH = 200;

export function excerptFromHtml(html: string, max = EXCERPT_LENGTH): string {
  return truncate(htmlToText(html), max);
}

// Used only if the runtime lacks Intl.Locale text info. Arabic, Hebrew,
// Syriac, Thaana and other right-to-left scripts.
const RTL_FALLBACK = new Set([
  'ar',
  'arc',
  'ckb',
  'dv',
  'fa',
  'he',
  'ks',
  'pnb',
  'ps',
  'sd',
  'skr',
  'syr',
  'ug',
  'ur',
  'yi',
]);

interface TextInfoLocale {
  getTextInfo?: () => { direction?: string };
  textInfo?: { direction?: string };
}

/** Writing direction for a language tag, from CLDR data via Intl.Locale when available. */
export function textDirection(lang: string): 'ltr' | 'rtl' {
  try {
    const locale = new Intl.Locale(lang).maximize() as Intl.Locale & TextInfoLocale;
    const info = locale.getTextInfo?.() ?? locale.textInfo;
    if (info?.direction === 'rtl' || info?.direction === 'ltr') return info.direction;
  } catch {
    // Fall through to the list.
  }
  const [language = ''] = lang.toLowerCase().split('-');
  return RTL_FALLBACK.has(language) ? 'rtl' : 'ltr';
}

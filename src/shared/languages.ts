import type { Locale } from './i18n';

// Languages a post can be written in (the list in the compose page). The API
// accepts any valid BCP 47 tag; this list just covers common choices.
export const POST_LANGUAGES = [
  'en',
  'es',
  'fr',
  'pt-BR',
  'pt-PT',
  'de',
  'it',
  'nl',
  'ca',
  'eu',
  'gl',
  'pl',
  'cs',
  'sv',
  'da',
  'nb',
  'fi',
  'el',
  'ro',
  'hu',
  'uk',
  'ru',
  'tr',
  'ar',
  'he',
  'fa',
  'ur',
  'hi',
  'bn',
  'id',
  'ms',
  'tl',
  'vi',
  'th',
  'ja',
  'ko',
  'zh-Hans',
  'zh-Hant',
  'sw',
] as const;

/** The post language that matches an interface language. */
export function defaultPostLanguage(locale: Locale): string {
  return locale;
}

export function languageName(tag: string, displayLocale: string): string {
  try {
    const names = new Intl.DisplayNames([displayLocale], { type: 'language' });
    return names.of(tag) ?? tag;
  } catch {
    return tag;
  }
}

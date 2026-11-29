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

/**
 * A language's name in that language, capitalized the way a menu shows it:
 * "Español", "Français", "Português (Brasil)". Used wherever a post's
 * language is listed, so each reader finds their own.
 */
export function autonym(tag: string): string {
  const name = languageName(tag, tag);
  const [first = '', ...rest] = Array.from(name);
  try {
    return first.toLocaleUpperCase(tag) + rest.join('');
  } catch {
    return first.toUpperCase() + rest.join('');
  }
}

/**
 * The languages offered in the compose page, by their own names: the
 * interface languages first, then the rest in alphabetical order.
 */
export function postLanguageOptions(
  current: string,
  firstTags: readonly string[],
  sortLocale: string,
): { tag: string; name: string }[] {
  const tags: string[] = [...POST_LANGUAGES];
  if (current && !tags.includes(current)) tags.push(current);
  const first = firstTags.filter((tag) => tags.includes(tag));
  const rest = tags
    .filter((tag) => !first.includes(tag))
    .map((tag) => ({ tag, name: autonym(tag) }))
    .sort((a, b) => a.name.localeCompare(b.name, sortLocale));
  return [...first.map((tag) => ({ tag, name: autonym(tag) })), ...rest];
}

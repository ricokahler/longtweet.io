import { en } from './locales/en';
import { es } from './locales/es';
import { fr } from './locales/fr';
import { ptBR } from './locales/pt-BR';
import type { Message, PluralCategory, PluralMessage, Vars } from './types';

export type { Message, PluralMessage, Vars } from './types';

export type MessageKey = keyof typeof en;
export type Catalog = Record<MessageKey, Message>;

export const LOCALES = ['en', 'es', 'fr', 'pt-BR'] as const;
export type Locale = (typeof LOCALES)[number];
export const DEFAULT_LOCALE: Locale = 'en';

/** Each language's own name, for the language switcher. */
export const LOCALE_NAMES: Record<Locale, string> = {
  en: 'English',
  es: 'Español',
  fr: 'Français',
  'pt-BR': 'Português (Brasil)',
};

export const CATALOGS: Record<Locale, Catalog> = { en, es, fr, 'pt-BR': ptBR };

export function isLocale(value: unknown): value is Locale {
  return typeof value === 'string' && (LOCALES as readonly string[]).includes(value);
}

/**
 * Picks the best supported locale for a list of preferred language tags,
 * such as navigator.languages: exact match first, then the same language
 * (es-MX -> es, pt-PT -> pt-BR), else English.
 */
export function matchLocale(preferred: readonly string[] | undefined | null): Locale {
  for (const tag of preferred ?? []) {
    const lower = tag.toLowerCase();
    const exact = LOCALES.find((locale) => locale.toLowerCase() === lower);
    if (exact) return exact;
    const language = lower.split('-')[0];
    const sameLanguage = LOCALES.find((locale) => locale.toLowerCase().split('-')[0] === language);
    if (sameLanguage) return sameLanguage;
  }
  return DEFAULT_LOCALE;
}

/** Parses an Accept-Language header into tags ordered by preference. */
export function parseAcceptLanguage(header: string | null | undefined): string[] {
  if (!header) return [];
  return header
    .split(',')
    .map((part) => {
      const [tag = '', ...params] = part.trim().split(';');
      const q = params.find((p) => p.trim().startsWith('q='));
      return { tag: tag.trim(), q: q ? Number(q.trim().slice(2)) : 1 };
    })
    .filter((entry) => entry.tag && entry.tag !== '*' && Number.isFinite(entry.q) && entry.q > 0)
    .sort((a, b) => b.q - a.q)
    .map((entry) => entry.tag);
}

const pluralRulesCache = new Map<string, Intl.PluralRules>();
const numberFormatCache = new Map<string, Intl.NumberFormat>();

function pluralRules(locale: Locale): Intl.PluralRules {
  let rules = pluralRulesCache.get(locale);
  if (!rules) {
    rules = new Intl.PluralRules(locale);
    pluralRulesCache.set(locale, rules);
  }
  return rules;
}

export function formatNumber(locale: Locale, value: number): string {
  let format = numberFormatCache.get(locale);
  if (!format) {
    format = new Intl.NumberFormat(locale);
    numberFormatCache.set(locale, format);
  }
  return format.format(value);
}

function interpolate(locale: Locale, template: string, vars: Vars | undefined): string {
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) => {
    const value = vars[name];
    if (value === undefined) return match;
    return typeof value === 'number' ? formatNumber(locale, value) : value;
  });
}

function selectPlural(locale: Locale, message: PluralMessage, count: number): string {
  // An explicit "zero" form wins for 0 even where CLDR has no zero category
  // (for example "Nenhuma publicação" in Portuguese).
  if (count === 0 && message.zero !== undefined) return message.zero;
  const category: PluralCategory = pluralRules(locale).select(count);
  return message[category] ?? message.other;
}

export function translate(locale: Locale, key: MessageKey, vars?: Vars): string {
  const message: Message = CATALOGS[locale][key] ?? CATALOGS[DEFAULT_LOCALE][key];
  if (typeof message === 'string') return interpolate(locale, message, vars);
  const count = typeof vars?.count === 'number' ? vars.count : 0;
  return interpolate(locale, selectPlural(locale, message, count), vars);
}

export type Translate = (key: MessageKey, vars?: Vars) => string;

export function createTranslator(locale: Locale): Translate {
  return (key, vars) => translate(locale, key, vars);
}

export function formatDate(
  locale: Locale,
  date: Date | string,
  options: Intl.DateTimeFormatOptions = { dateStyle: 'long' },
): string {
  const value = typeof date === 'string' ? new Date(date) : date;
  return new Intl.DateTimeFormat(locale, options).format(value);
}

/** Placeholder names used by a message, for the catalog tests. */
export function placeholders(message: Message): string[] {
  const texts = typeof message === 'string' ? [message] : Object.values(message);
  const names = new Set<string>();
  for (const text of texts) {
    for (const match of text.matchAll(/\{(\w+)\}/g)) names.add(match[1] ?? '');
  }
  return [...names].sort();
}

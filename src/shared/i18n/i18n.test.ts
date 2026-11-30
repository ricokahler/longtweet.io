import { describe, expect, it } from 'vitest';
import {
  CATALOGS,
  LOCALE_NAMES,
  LOCALES,
  matchLocale,
  parseAcceptLanguage,
  placeholders,
  translate,
  type MessageKey,
} from './index';

const englishKeys = Object.keys(CATALOGS.en).sort() as MessageKey[];

describe('catalogs', () => {
  it.each(LOCALES)('%s has exactly the English keys', (locale) => {
    expect(Object.keys(CATALOGS[locale]).sort()).toEqual(englishKeys);
  });

  it.each(LOCALES)('%s uses the same placeholders as English', (locale) => {
    for (const key of englishKeys) {
      expect(placeholders(CATALOGS[locale][key]), `${locale} ${key}`).toEqual(
        placeholders(CATALOGS.en[key]),
      );
    }
  });

  it.each(LOCALES)('%s has no empty strings', (locale) => {
    for (const key of englishKeys) {
      const message = CATALOGS[locale][key];
      const texts = typeof message === 'string' ? [message] : Object.values(message);
      for (const text of texts) expect(text.trim(), `${locale} ${key}`).not.toBe('');
    }
  });

  it.each(LOCALES)('%s plural messages cover every plural category of the language', (locale) => {
    const categories = new Intl.PluralRules(locale).resolvedOptions().pluralCategories;
    for (const key of englishKeys) {
      const message = CATALOGS[locale][key];
      if (typeof message === 'string') continue;
      for (const category of categories) {
        expect(message[category], `${locale} ${key} ${category}`).toBeTypeOf('string');
      }
      // Every form uses exactly the English placeholders. The only exception:
      // a "zero" or "one" form may spell the number out instead of {count}
      // ("Nenhuma publicação", "tu única publicación").
      const english = placeholders(CATALOGS.en[key]);
      for (const [category, form] of Object.entries(message)) {
        const used = placeholders(form);
        const mayDropCount = category === 'zero' || category === 'one';
        const expected =
          mayDropCount && !used.includes('count')
            ? english.filter((name) => name !== 'count')
            : english;
        expect(used, `${locale} ${key} ${category}`).toEqual(expected);
      }
    }
  });

  it.each(LOCALES)('%s keeps the house style (no em dashes, "X" not "Twitter")', (locale) => {
    for (const key of englishKeys) {
      const message = CATALOGS[locale][key];
      const texts = typeof message === 'string' ? [message] : Object.values(message);
      for (const text of texts) {
        expect(text, `${locale} ${key}`).not.toContain(String.fromCharCode(0x2014));
        expect(text.toLowerCase(), `${locale} ${key}`).not.toContain('twitter');
      }
    }
  });
});

describe('translate', () => {
  it('interpolates and formats numbers in the locale', () => {
    expect(translate('en', 'compose.charOver', { count: 300412, max: 300000 })).toBe(
      '300,412 of 300,000 characters',
    );
    expect(translate('es', 'posts.signedInX', { handle: 'rico' })).toBe(
      'Sesión iniciada como @rico en X.',
    );
    expect(translate('fr', 'compose.charOver', { count: 300412, max: 300000 })).toMatch(
      /^300\s412 sur 300\s000 caractères$/u,
    );
  });

  it('picks plural forms with Intl.PluralRules', () => {
    expect(translate('en', 'compose.charCount', { count: 1 })).toBe('1 character');
    expect(translate('en', 'compose.charCount', { count: 2 })).toBe('2 characters');
    expect(translate('fr', 'compose.charCount', { count: 0 })).toBe('0 caractère');
    expect(translate('fr', 'compose.charCount', { count: 1000000 })).toMatch(/de caractères$/);
    expect(translate('pt-BR', 'compose.charCount', { count: 0 })).toBe('0 caracteres');
    expect(translate('pt-BR', 'compose.charCount', { count: 1 })).toBe('1 caractere');
    expect(translate('es', 'compose.charCount', { count: 1 })).toBe('1 carácter');
  });

  it('leaves unknown placeholders untouched', () => {
    expect(translate('en', 'posts.signedInX')).toBe('Signed in as @{handle} on X.');
  });
});

describe('copy rules (design/DESIGN.md, "Copy")', () => {
  const englishTexts = englishKeys.flatMap((key) => {
    const message = CATALOGS.en[key];
    return (typeof message === 'string' ? [message] : Object.values(message)).map(
      (text) => [key, text] as const,
    );
  });

  it('never says please, sorry or oops', () => {
    for (const [key, text] of englishTexts) {
      expect(text, key).not.toMatch(/\b(please|sorry|oops)\b/i);
    }
  });

  it('never counts users or posts', () => {
    for (const [key, text] of englishTexts) {
      expect(text, key).not.toMatch(/\{count\}\s+(posts?|users?|people|writers?)/i);
      expect(text, key).not.toMatch(/\b(join|thousands of|millions of)\b/i);
    }
  });

  it('keeps the line under the home buttons exactly as agreed', () => {
    expect(CATALOGS.en['home.since']).toBe('Free since 2020. No ads, no cookies, no trackers.');
  });

  it('writes Português without the country in the language switcher', () => {
    expect(LOCALE_NAMES).toEqual({
      en: 'English',
      es: 'Español',
      fr: 'Français',
      'pt-BR': 'Português',
    });
  });
});

describe('locale negotiation', () => {
  it('matches exact tags, then the language, else English', () => {
    expect(matchLocale(['pt-BR'])).toBe('pt-BR');
    expect(matchLocale(['pt-PT', 'en'])).toBe('pt-BR');
    expect(matchLocale(['es-MX'])).toBe('es');
    expect(matchLocale(['FR-ca'])).toBe('fr');
    expect(matchLocale(['de-DE', 'fr'])).toBe('fr');
    expect(matchLocale(['ja'])).toBe('en');
    expect(matchLocale([])).toBe('en');
    expect(matchLocale(undefined)).toBe('en');
  });

  it('parses Accept-Language by quality', () => {
    expect(parseAcceptLanguage('fr-CA,fr;q=0.9,en;q=0.8')).toEqual(['fr-CA', 'fr', 'en']);
    expect(parseAcceptLanguage('en;q=0.5, es')).toEqual(['es', 'en']);
    expect(parseAcceptLanguage('*')).toEqual([]);
    expect(parseAcceptLanguage(undefined)).toEqual([]);
  });
});

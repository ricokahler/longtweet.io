export type PluralCategory = 'zero' | 'one' | 'two' | 'few' | 'many' | 'other';

/**
 * A plural message has one string per Intl.PluralRules category ("other" is
 * required). "zero" is also used for a count of 0 in any language.
 */
export type PluralMessage = Partial<Record<PluralCategory, string>> & { other: string };

export type Message = string | PluralMessage;

export type Vars = Record<string, string | number>;

import { franc } from 'franc-min';

/**
 * franc-min returns ISO 639-3 codes. The new model stores BCP 47 tags, which
 * use the two-letter ISO 639-1 code when there is one. This covers every
 * language franc-min can return.
 */
const TO_BCP47: Record<string, string> = {
  amh: 'am',
  arb: 'ar',
  azj: 'az',
  bel: 'be',
  ben: 'bn',
  bho: 'bho',
  bos: 'bs',
  bul: 'bg',
  ceb: 'ceb',
  ces: 'cs',
  ckb: 'ckb',
  cmn: 'zh',
  deu: 'de',
  ell: 'el',
  eng: 'en',
  fra: 'fr',
  fuv: 'fuv',
  guj: 'gu',
  hau: 'ha',
  hin: 'hi',
  hms: 'hms',
  hnj: 'hnj',
  hrv: 'hr',
  hun: 'hu',
  ibo: 'ig',
  ilo: 'ilo',
  ind: 'id',
  ita: 'it',
  jav: 'jv',
  jpn: 'ja',
  kan: 'kn',
  kaz: 'kk',
  kin: 'rw',
  koi: 'koi',
  kor: 'ko',
  lin: 'ln',
  mad: 'mad',
  mag: 'mag',
  mai: 'mai',
  mal: 'ml',
  mar: 'mr',
  mya: 'my',
  nld: 'nl',
  npi: 'ne',
  nya: 'ny',
  pan: 'pa',
  pbu: 'ps',
  pes: 'fa',
  plt: 'mg',
  pol: 'pl',
  por: 'pt',
  qug: 'qug',
  ron: 'ro',
  run: 'rn',
  rus: 'ru',
  sin: 'si',
  skr: 'skr',
  som: 'so',
  spa: 'es',
  srp: 'sr',
  sun: 'su',
  swe: 'sv',
  swh: 'sw',
  tam: 'ta',
  tel: 'te',
  tgl: 'tl',
  tha: 'th',
  tur: 'tr',
  ukr: 'uk',
  urd: 'ur',
  uzn: 'uz',
  vie: 'vi',
  yor: 'yo',
  zlm: 'ms',
  zul: 'zu',
  zyb: 'zyb',
};

// Languages franc-min knows in more than one script. For these the tag gets
// a script subtag when the text is not in the language's usual script, so
// for example Jawi (Malay in Arabic script) is marked ms-Arab and renders
// right to left.
const MULTI_SCRIPT = new Set(['azj', 'bos', 'srp', 'uzn', 'zlm']);

const SCRIPTS: [string, RegExp][] = [
  ['Latn', /\p{Script=Latin}/gu],
  ['Cyrl', /\p{Script=Cyrillic}/gu],
  ['Arab', /\p{Script=Arabic}/gu],
];

function dominantScript(text: string): string | undefined {
  let best: string | undefined;
  let bestCount = 0;
  for (const [script, re] of SCRIPTS) {
    const count = text.match(re)?.length ?? 0;
    if (count > bestCount) {
      best = script;
      bestCount = count;
    }
  }
  return best;
}

// Right-to-left scripts, by ISO 15924 code. franc-min knows no Hebrew at
// all, and gives up on short text, so when it is unsure the direction comes
// from the first strong character instead (as dir="auto" would).
const RTL_SCRIPTS: [string, RegExp][] = [
  ['Hebr', /\p{Script=Hebrew}/u],
  ['Arab', /\p{Script=Arabic}/u],
  ['Syrc', /\p{Script=Syriac}/u],
  ['Thaa', /\p{Script=Thaana}/u],
  ['Nkoo', /\p{Script=Nko}/u],
  ['Samr', /\p{Script=Samaritan}/u],
  ['Mand', /\p{Script=Mandaic}/u],
  ['Adlm', /\p{Script=Adlam}/u],
  ['Rohg', /\p{Script=Hanifi_Rohingya}/u],
  ['Yezi', /\p{Script=Yezidi}/u],
];

/** The script of the first strong (letter) character when it is right to left; null for left to right or none. */
export function firstStrongRtlScript(text: string): string | null {
  for (const ch of text) {
    if (!/\p{L}/u.test(ch)) continue;
    for (const [code, re] of RTL_SCRIPTS) if (re.test(ch)) return code;
    return null;
  }
  return null;
}

export interface DetectedLang {
  /**
   * BCP 47 tag. 'und' when the language is unclear and the text starts left
   * to right; 'und-<Script>' (for example und-Hebr) when it is unclear but
   * the text starts in a right-to-left script, so the page still renders
   * right to left.
   */
  lang: string;
  /** What franc returned, kept for the report. */
  iso6393: string;
}

/**
 * Detects the language of a post from its title and visible text.
 * `directionText` (the body) decides the direction when franc is unsure.
 */
export function detectLang(text: string, directionText: string = text): DetectedLang {
  // franc is linear in input size; a long sample is plenty.
  const sample = text.length > 20000 ? text.slice(0, 20000) : text;
  const code = franc(sample, { minLength: 20 });
  if (code === 'und') {
    const script = firstStrongRtlScript(directionText) ?? firstStrongRtlScript(text);
    return { lang: script ? `und-${script}` : 'und', iso6393: code };
  }
  let lang = TO_BCP47[code] ?? code;
  if (MULTI_SCRIPT.has(code)) {
    const actual = dominantScript(sample);
    const usual = new Intl.Locale(lang).maximize().script;
    if (actual && usual && actual !== usual) lang = `${lang}-${actual}`;
  }
  return { lang, iso6393: code };
}

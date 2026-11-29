import { describe, expect, it } from 'vitest';
import { POST_LANGUAGES } from '../languages';
import type { PostRecord } from '../types';
import { renderMarkdown } from './markdown';
import { POST_CSS, postCss } from './post-css';
import { renderPostBody, renderPostPage } from './post-page';
import { escapeHtml, excerptFromHtml } from './text';

// The post page budget (design/DESIGN.md, "The post page budget"):
//
// 1. Fixed overhead is what Long Tweet adds to a post: the bytes of the whole
//    page, minus the bytes of the article's HTML, minus the bytes of the
//    title (as written in the page, escaped) for each place the whole title
//    has to be: the <title> and the <h1>. Everything else is overhead,
//    including the preview title (og:title) and the description, which are
//    capped on their escaped bytes. Fixed overhead is at most 4,096 bytes
//    for a post that needs none of the conditional formatting styles, in
//    every language the compose page offers, at every title length, whatever
//    characters the title and text use. With the conditional styles it is at
//    most 5,120 bytes.
// 2. 2,000 characters of plain English prose, with a title of up to 100
//    characters, make a page of at most 10,240 bytes.
//
// Markdown that expands when rendered (links, emphasis) adds article bytes,
// which rule 1 already leaves out; so a link-heavy post is held to rule 1,
// not rule 2. No cap on the whole page can hold in every script: a title of
// 500 Japanese characters is 1,500 bytes, and the page needs it twice.

const FIXED_OVERHEAD_MAX = 4096;
const FIXED_OVERHEAD_WITH_FORMATTING_MAX = 5120;
const PLAIN_ENGLISH_TOTAL_MAX = 10240;
const TITLE_LENGTHS = [0, 65, 91, 200, 500];
const POST_LENGTH = 2000;

const bytes = (text: string) => new TextEncoder().encode(text).length;

/** `length` characters of Markdown: `paragraph` repeated, cut to size. */
function fill(paragraph: string, length = POST_LENGTH): string {
  let markdown = '';
  while (Array.from(markdown).length < length) markdown += `${paragraph}\n\n`;
  return Array.from(markdown).slice(0, length).join('');
}

/** A title of exactly `length` characters: `seed` repeated, cut to size. */
function titleOf(seed: string, length: number): string {
  let title = '';
  while (Array.from(title).length < length) title += seed;
  const characters = Array.from(title).slice(0, length);
  // A title never starts or ends in a space (it would be trimmed, and be shorter).
  for (const at of [0, characters.length - 1]) {
    if (characters[at] === ' ') characters[at] = 'x';
  }
  return characters.join('');
}

// Text for every language the compose page offers, in that language's
// script, so each is measured with the bytes its characters really take.
const LATIN = 'Žluťoučký kůň, ça déjà vu, Grüße aus Łódź, çğüşö, tiếng Việt có dấu, ñandú. ';
const SAMPLES: Record<string, string> = {
  en: 'A long title about static pages and small budgets, and why they matter to readers. ',
  es: 'Un título largo sobre páginas estáticas y presupuestos pequeños, y por qué importan a quien lee. ',
  fr: 'Un long titre sur les pages statiques et les petits budgets, et pourquoi ils comptent pour les lecteurs. ',
  'pt-BR':
    'Um título longo sobre páginas estáticas e orçamentos pequenos, e por que eles importam para quem lê. ',
  el: 'Μια μεγάλη ανάρτηση για στατικές σελίδες και μικρούς προϋπολογισμούς. ',
  ru: 'Длинная запись о статических страницах и маленьких бюджетах. ',
  uk: 'Довгий допис про статичні сторінки та невеликі бюджети. ',
  he: 'פוסט ארוך על דפים סטטיים ותקציבים קטנים. ',
  ar: 'عنوان طويل عن الصفحات الثابتة والميزانيات الصغيرة ولماذا تهم القراء في كل مكان. ',
  fa: 'یک نوشته طولانی درباره صفحه‌های ایستا و بودجه‌های کوچک. ',
  ur: 'جامد صفحات اور چھوٹے بجٹ کے بارے میں ایک طویل تحریر۔ ',
  hi: 'स्थिर पृष्ठों और छोटे बजट के बारे में एक लंबी पोस्ट। ',
  bn: 'স্থির পাতা আর ছোট বাজেট নিয়ে একটি দীর্ঘ লেখা। ',
  th: 'โพสต์ยาวเกี่ยวกับหน้าเว็บแบบคงที่และงบประมาณที่เล็ก ',
  ja: '静的なページと小さな予算について考えたこと、そしてそれがなぜ読者にとって大切なのかを、できるだけ短くまとめました。',
  ko: '정적인 페이지와 작은 예산에 관한 긴 글입니다. ',
  'zh-Hans': '一篇关于静态页面和小预算的长文章，以及它们为什么对读者重要。',
  'zh-Hant': '一篇關於靜態頁面和小預算的長文章，以及它們為什麼對讀者重要。',
};
const sampleFor = (lang: string) => SAMPLES[lang] ?? LATIN;

// Text that grows when escaped: quotes, ampersands and angle brackets.
const ESCAPING = `"Quotes" & <angle brackets> & 'apostrophes' & "more" <tags>. `;

// A plain post: paragraphs of text, no formatting at all.
const plain = (lang: string) => fill(sampleFor(lang));
// A post of nothing but quotes (each one is six bytes once escaped).
const QUOTES_ONLY = '"'.repeat(POST_LENGTH);
// Links and emphasis on every line: the article grows, nothing else does.
const LINK_HEAVY = fill(
  'See [the guide](https://example.com/guide/getting-started), **the [source code](https://example.com/source)** and _[a third link](https://example.com/three?with=a&query=string)_.',
);
// Every kind of formatting, so the page carries every conditional style.
const FORMATTING_HEAVY = fill(
  [
    '# A heading',
    '## A section with **bold**, _italic_ and `code`',
    '> A quotation that runs on.\n> And on.',
    '- one\n- two\n  - nested\n1. first\n2. second',
    '```\nconst page = render(post);\nawait bucket.put(post.id, page);\n```',
    '| a | b |\n|---|---|\n| 1 | 2 |',
    '---',
    '![Load test](/load-test-result.png) and [a link](https://example.com).',
  ].join('\n\n'),
);
// 2,000 characters of plain English prose: sentences, no Markdown at all.
const PLAIN_ENGLISH_PROSE = fill(
  'Long Tweet renders each post once into a small static page. Readers get it straight from the network, so it opens right away, even on a slow connection.',
);

function render(lang: string, title: string, markdown: string): string {
  const post: PostRecord = {
    id: 'abc123XYZ',
    authorId: 'x-987520772',
    authorHandle: 'rico_kahler',
    provider: 'x',
    title,
    lang,
    uiLocale: 'en',
    createdAt: '2026-11-29T16:49:00.000Z',
    excerpt: excerptFromHtml(renderMarkdown(markdown)),
  };
  return renderPostPage({
    post,
    content: { markdown },
    siteUrl: 'https://longtweet.example',
    siteName: 'Long Tweet',
  });
}

/** Renders the whole page and measures it the way the contract counts. */
function measure(lang: string, title: string, markdown: string) {
  const html = render(lang, title, markdown);
  const article = renderPostBody({ markdown });
  const writtenTitle = escapeHtml(title);
  // The article and the whole title are in the page as counted.
  expect(html).toContain(`<article>${article}</article>`);
  if (title) {
    expect(html).toContain(`<title>${writtenTitle}</title>`);
    expect(html).toContain(`<h1>${writtenTitle}</h1>`);
  } else {
    expect(html).not.toContain('<h1>');
  }
  return {
    total: bytes(html),
    fixed: bytes(html) - bytes(article) - (title ? 2 : 0) * bytes(writtenTitle),
    formattingCss: bytes(postCss(article)) - bytes(postCss('')),
    article,
  };
}

describe('the post page budget (design/DESIGN.md, "The post page budget")', () => {
  it('covers every language the compose page offers', () => {
    expect(POST_LANGUAGES).toHaveLength(39);
    // Every script with characters of more than one byte has its own text.
    for (const lang of ['el', 'ru', 'he', 'ar', 'hi', 'bn', 'th', 'ja', 'ko', 'zh-Hans']) {
      expect(sampleFor(lang), lang).not.toBe(LATIN);
    }
  });

  describe('rule 1: fixed overhead at most 4,096 bytes without conditional styles', () => {
    it.each(POST_LANGUAGES)(
      '%s: plain and escaping-heavy posts, titles of 0, 65, 91, 200 and 500 characters',
      (lang) => {
        const contents = [
          { kind: 'plain', titleSeed: sampleFor(lang), markdown: plain(lang) },
          { kind: 'escaping-heavy', titleSeed: ESCAPING, markdown: fill(ESCAPING) },
          { kind: 'quotes only', titleSeed: '"', markdown: QUOTES_ONLY },
          { kind: 'link-heavy', titleSeed: sampleFor(lang), markdown: LINK_HEAVY },
        ];
        for (const { kind, titleSeed, markdown } of contents) {
          expect(Array.from(markdown), kind).toHaveLength(POST_LENGTH);
          for (const length of TITLE_LENGTHS) {
            const title = titleOf(titleSeed, length);
            expect(Array.from(title), `${kind} title`).toHaveLength(length);
            const measured = measure(lang, title, markdown);
            const label = `${lang}, ${kind}, title of ${length}`;
            // None of these posts needs a conditional style.
            expect(measured.formattingCss, label).toBe(0);
            expect(measured.fixed, label).toBeLessThanOrEqual(FIXED_OVERHEAD_MAX);
          }
        }
      },
    );
  });

  describe('rule 1: fixed overhead at most 5,120 bytes with every conditional style', () => {
    it.each(POST_LANGUAGES)(
      '%s: a post with every kind of formatting, every title length',
      (lang) => {
        for (const length of TITLE_LENGTHS) {
          for (const titleSeed of [sampleFor(lang), ESCAPING]) {
            const measured = measure(lang, titleOf(titleSeed, length), FORMATTING_HEAVY);
            // Every conditional style is in use: this is the most a page can carry.
            expect(postCss(measured.article)).toBe(POST_CSS);
            expect(measured.fixed, `${lang}, title of ${length}`).toBeLessThanOrEqual(
              FIXED_OVERHEAD_WITH_FORMATTING_MAX,
            );
            // Without those styles it is a plain page, inside the plain budget.
            expect(measured.fixed - measured.formattingCss).toBeLessThanOrEqual(FIXED_OVERHEAD_MAX);
          }
        }
      },
    );

    it('the formatting-heavy post really uses every kind of formatting', () => {
      const article = renderPostBody({ markdown: FORMATTING_HEAVY });
      for (const tag of [
        '<h2',
        '<ul',
        '<ol',
        '<blockquote',
        '<pre',
        '<code',
        '<img',
        '<table',
        '<hr',
      ]) {
        expect(article, tag).toContain(tag);
      }
    });
  });

  describe('rule 2: 2,000 characters of plain English prose, at most 10,240 bytes in all', () => {
    it('is prose: sentences, no Markdown', () => {
      expect(Array.from(PLAIN_ENGLISH_PROSE)).toHaveLength(POST_LENGTH);
      expect(PLAIN_ENGLISH_PROSE).not.toMatch(/[[\]()*_`#>|-]/);
    });

    it.each([0, 65, 91, 100])('title of %i characters', (length) => {
      const title = titleOf(sampleFor('en'), length);
      expect(Array.from(title)).toHaveLength(length);
      expect(measure('en', title, PLAIN_ENGLISH_PROSE).total).toBeLessThanOrEqual(
        PLAIN_ENGLISH_TOTAL_MAX,
      );
    });
  });
});

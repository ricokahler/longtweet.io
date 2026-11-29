import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import type { PostContent, PostRecord } from '../types';
import { renderMarkdown } from './markdown';
import { NOT_FOUND_CSP, renderNotFoundPage } from './not-found-page';
import { POST_CSS, postCss, scopedProseCss } from './post-css';
import {
  AUTHOR_SCRIPT_PATH,
  FAVICON_DATA_URI,
  formatPostDate,
  POST_CSP,
  POST_SCRIPT,
  POST_SCRIPT_HASH,
  postChromeLocale,
  renderPostBody,
  renderPostPage,
} from './post-page';
import { sanitizeBodyHtml } from './sanitize';
import { excerptFromHtml, htmlToText, textDirection, truncate, truncateBytes } from './text';

const basePost: PostRecord = {
  id: 'abc123XYZ',
  authorId: 'l-author000000001',
  authorHandle: 'rico',
  provider: 'local',
  title: 'Hello world',
  lang: 'en',
  uiLocale: 'en',
  createdAt: '2026-11-29T16:49:00.000Z',
  excerpt: 'A short excerpt.',
};

function page(post: Partial<PostRecord> = {}, content: PostContent = { markdown: 'Hello.' }) {
  return renderPostPage({
    post: { ...basePost, ...post },
    content,
    siteUrl: 'https://longtweet.example',
    siteName: 'Long Tweet',
  });
}

/** Everything after the head: the visible page. */
function bodyOf(html: string): string {
  return html.slice(html.indexOf('<header'));
}

describe('renderMarkdown', () => {
  it('renders common Markdown', () => {
    const html = renderMarkdown(
      [
        '# Title',
        '',
        'Some **bold**, _italic_ and `code`.',
        '',
        '- one',
        '- two',
        '',
        '1. first',
        '',
        '> quoted',
        '',
        '```',
        'const x = 1 < 2;',
        '```',
        '',
        '---',
        '',
        '| a | b |',
        '|---|---|',
        '| 1 | 2 |',
      ].join('\n'),
    );
    // The post title is the page's only h1, so a body "#" becomes an h2.
    expect(html).toContain('<h2>Title</h2>');
    expect(html).not.toContain('<h1>');
    expect(html).toContain('<strong>bold</strong>');
    expect(html).toContain('<em>italic</em>');
    expect(html).toContain('<code>code</code>');
    expect(html).toContain('<ul>');
    expect(html).toContain('<ol>');
    expect(html).toContain('<blockquote>');
    expect(html).toContain('<pre><code>const x = 1 &lt; 2;');
    expect(html).toContain('<hr>');
    expect(html).toContain('<table>');
  });

  it('adds rel="noopener nofollow ugc" to links and linkifies bare URLs', () => {
    expect(renderMarkdown('[site](https://example.com)')).toContain(
      '<a href="https://example.com" rel="noopener nofollow ugc">site</a>',
    );
    expect(renderMarkdown('see https://example.org/page now')).toContain(
      '<a href="https://example.org/page" rel="noopener nofollow ugc">',
    );
  });

  it('shows images from other sites as links, so a post never loads anything from another site', () => {
    for (const src of [
      'https://example.com/cat.png',
      'http://example.com/cat.png',
      '//example.com/cat.png',
    ]) {
      const html = renderMarkdown(`![a cat](${src})`);
      expect(html).not.toContain('<img');
      expect(html).toContain(`<a class="img" href="${src}" rel="noopener nofollow ugc">a cat</a>`);
    }
  });

  it('shows same-site images inline', () => {
    expect(renderMarkdown('![Load test result](/load-test-result.png)')).toContain(
      '<img src="/load-test-result.png" alt="Load test result" loading="lazy" decoding="async">',
    );
  });

  it.each([
    ['raw script tag', '<script>alert(1)</script>'],
    ['img onerror', '<img src=x onerror=alert(1)>'],
    ['iframe', '<iframe src="https://evil.example"></iframe>'],
    ['style tag', '<style>body{display:none}</style>'],
    ['svg onload', '<svg onload=alert(1)>'],
  ])('escapes raw HTML: %s', (_, source) => {
    const html = renderMarkdown(source);
    expect(html).not.toMatch(/<(script|img|iframe|style|svg)/i);
    expect(html).toContain('&lt;');
  });

  it.each([
    'javascript:alert(1)',
    'JAVASCRIPT:alert(1)',
    ' javascript:alert(1)',
    'java\tscript:alert(1)',
    'vbscript:msgbox(1)',
    'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
    'data:image/png;base64,iVBORw0KGgo=',
    'file:///etc/passwd',
  ])('refuses dangerous link URL %s', (url) => {
    const html = renderMarkdown(`[click](${url}) ![img](${url})`);
    expect(html).not.toMatch(/href="\s*(javascript|vbscript|data|file):/i);
    expect(html).not.toContain('<a');
  });

  it('escapes attribute breakouts in link URLs and titles', () => {
    const html = renderMarkdown('[x](https://e.com/"onmouseover="alert(1) "t\\"itle")');
    expect(html).not.toMatch(/"\s*onmouseover=/);
  });
});

describe('renderPostPage', () => {
  it('is a complete document in the post language, with the title, byline and date', () => {
    const html = page({ lang: 'es', title: 'Hola' }, { markdown: 'Texto.' });
    expect(html.startsWith('<!doctype html><html lang="es"><meta charset=utf-8>')).toBe(true);
    expect(html).toContain('<title>Hola</title>');
    expect(html).toContain('<h1>Hola</h1>');
    expect(html).toContain(
      '<p class=by>Por rico · <time datetime=2026-11-29>29 de noviembre de 2026</time></p>',
    );
    expect(html).toContain('<article><p>Texto.</p>\n</article>');
  });

  it('has the design structure: nameplate and Write, then main, then the footer', () => {
    const html = page();
    expect(html).toContain(
      '<header><a class=w href=/><b aria-hidden=true>¶</b> Long Tweet</a><a class=b href=/compose>Write</a></header>',
    );
    expect(html).toContain('<main data-author="l-author000000001"><h1>Hello world</h1>');
    // The favicon is inlined, so a reader's browser makes one request.
    expect(html).toContain(`<link rel=icon href="${FAVICON_DATA_URI}">`);
    expect(FAVICON_DATA_URI.startsWith('data:image/svg+xml,')).toBe(true);
    expect(html).not.toContain('/favicon.svg');
    expect(html).toContain(
      '<p>Published with Long Tweet. Free, with no ads, no cookies and no trackers.</p>',
    );
    expect(html).toContain('<p><a href=/about>About</a><a href=/privacy>Privacy</a></p>');
    // No language switcher, no list of other posts, no report link: a post stands alone.
    expect(html).not.toMatch(/report|hreflang/i);
  });

  it('sets right-to-left direction for RTL languages, and keeps English words left to right', () => {
    const html = page({ lang: 'ar' });
    expect(html).toContain('<html lang="ar" dir=rtl>');
    expect(html).toContain('<header lang=en dir=ltr>');
    expect(textDirection('he')).toBe('rtl');
    expect(textDirection('ckb')).toBe('rtl');
    expect(textDirection('ha')).toBe('ltr');
    expect(textDirection('pt-BR')).toBe('ltr');
  });

  it('carries the strict CSP and noindex in meta tags', () => {
    const html = page();
    expect(html).toContain(`<meta http-equiv="Content-Security-Policy" content="${POST_CSP}">`);
    expect(POST_CSP).toBe(
      `default-src 'none';style-src 'unsafe-inline';script-src '${POST_SCRIPT_HASH}' 'self';connect-src 'self';img-src 'self' data:;base-uri 'none';form-action 'none'`,
    );
    expect(html).toContain('<meta name="robots" content="noindex, nofollow">');
    // Referrer-Policy comes as a response header (RESPONSE_SECURITY_HEADERS).
    // The CSP meta tag must come before anything it governs.
    expect(html.indexOf('Content-Security-Policy')).toBeLessThan(html.indexOf('<style>'));
  });

  it('pins the CSP hash of its one inline script', () => {
    const hash = `sha256-${createHash('sha256').update(POST_SCRIPT).digest('base64')}`;
    expect(POST_SCRIPT_HASH).toBe(hash);
    const scripts = [...page().matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
    expect(scripts).toEqual([POST_SCRIPT]);
  });

  describe('the inline script', () => {
    function run(session: unknown, author = 'l-author000000001') {
      const imports: string[] = [];
      const storage: Record<string, string> = {};
      if (session !== undefined) storage['longtweet.session'] = JSON.stringify(session);
      const document = { querySelector: () => ({ dataset: { author } }) };
      // Run it the way a browser would, in a fresh context, with import() stubbed.
      runInNewContext(POST_SCRIPT.replace('import(', '__import('), {
        localStorage: storage,
        document,
        __import: (path: string) => imports.push(path),
      });
      return imports;
    }
    const future = new Date(Date.now() + 60_000).toISOString();
    const past = new Date(Date.now() - 60_000).toISOString();

    it('loads the author controls only for the signed-in author', () => {
      const user = { id: 'l-author000000001' };
      expect(run({ token: 't', expiresAt: future, user })).toEqual([AUTHOR_SCRIPT_PATH]);
      expect(run({ token: 't', expiresAt: future, user: { id: 'someone-else' } })).toEqual([]);
      // An expired session loads nothing, like a reader.
      expect(run({ token: 't', expiresAt: past, user })).toEqual([]);
      expect(run({ token: 't', user })).toEqual([]);
      expect(run({ token: 't', expiresAt: 'not a date', user })).toEqual([]);
      expect(run(undefined)).toEqual([]);
      expect(run('not an object')).toEqual([]);
    });
  });

  it('makes no third-party requests and has no external resources', () => {
    const html = page({}, { markdown: '![x](https://evil.example/x.png)' });
    expect(html).not.toMatch(/<(img|script|link)[^>]+(src|href)="https?:/i);
    expect(html).not.toMatch(/<link[^>]+rel="stylesheet"/);
    expect(html).not.toContain('@import');
    expect(html).not.toMatch(/font-face|fonts\.googleapis/);
  });

  it('has the tags link previews need, each once', () => {
    const html = page({ title: 'My title', excerpt: 'About things.' });
    expect(html).toContain('<meta property=og:title content="My title">');
    expect(html).toContain(
      '<meta name=description property=og:description content="About things.">',
    );
    expect(html).toContain('<meta name=twitter:card content=summary>');
    // X reads the og: tags, so nothing is said twice for it.
    expect(html).not.toMatch(/twitter:title|twitter:description/);
    expect(html).not.toMatch(/og:url|og:type|og:site_name|article:published_time/);
    expect(html.match(/About things\./g)).toHaveLength(1);
  });

  const DESCRIPTION = /name=description property=og:description content="([^"]*)"/;
  const PREVIEW_TITLE = /property=og:title content="([^"]*)"/;
  const utf8 = (text: string | undefined) => new TextEncoder().encode(text ?? '').length;

  it('keeps the description short: 160 bytes in any script', () => {
    const english = DESCRIPTION.exec(page({ excerpt: 'word '.repeat(60).trim() }))?.[1];
    expect(Array.from(english ?? '').length).toBeLessThanOrEqual(160);
    expect(english?.endsWith('…')).toBe(true);
    const japanese = page({ lang: 'ja', excerpt: '静的なページは小さくて速い。'.repeat(20) });
    expect(utf8(DESCRIPTION.exec(japanese)?.[1])).toBeLessThanOrEqual(160);
  });

  it('shortens a long title for the preview only: 70 characters and 120 bytes', () => {
    const long = 'A title that runs on and on, well past what any link preview will ever show';
    const english = page({ title: long });
    expect(Array.from(PREVIEW_TITLE.exec(english)?.[1] ?? '').length).toBeLessThanOrEqual(70);
    expect(PREVIEW_TITLE.exec(english)?.[1]?.endsWith('…')).toBe(true);
    // The page's own title and heading keep every word.
    expect(english).toContain(`<title>${long}</title>`);
    expect(english).toContain(`<h1>${long}</h1>`);

    const kanji =
      '静的なページと小さな予算について考えたこと、そしてそれがなぜ読者にとって大切なのか';
    const japanese = page({ lang: 'ja', title: kanji });
    expect(utf8(PREVIEW_TITLE.exec(japanese)?.[1])).toBeLessThanOrEqual(120);
    expect(japanese).toContain(`<h1>${kanji}</h1>`);
    // A short title is not touched.
    expect(page({ title: 'Hello world' })).toContain(
      '<meta property=og:title content="Hello world">',
    );
  });

  it('shares only the link: X and Bluesky build the card from the page', () => {
    const html = page({ title: 'Share me' });
    const link = 'https://longtweet.example/abc123XYZ';
    expect(html).toContain(
      `<a class=b href="https://x.com/intent/post?url=${link}">Share on X</a>`,
    );
    expect(html).toContain(
      `<a class=b href="https://bsky.app/intent/compose?text=${link}">Share on Bluesky</a>`,
    );
  });

  it('writes the fixed words in the post language, or in English for other languages', () => {
    const french = page({ lang: 'fr', uiLocale: 'en' });
    expect(french).toContain('<a class=b href=/compose>Écrire</a>');
    expect(french).toContain('Partager sur X');
    expect(french).toContain('Par rico · <time datetime=2026-11-29>29 novembre 2026</time>');
    expect(french).not.toMatch(/ lang="?en/);

    const brazil = page({ lang: 'pt-BR' });
    expect(brazil).toContain('Compartilhar no Bluesky');

    const german = page({ lang: 'de', uiLocale: 'fr' });
    expect(german).toContain('<footer lang=en>');
    expect(german).toContain(
      '<p class=by lang=en>By rico · <time datetime=2026-11-29 lang="de">29. November 2026</time></p>',
    );
    // A language without date data never falls back to the host's locale.
    expect(formatPostDate('tlh', 'en', '2026-11-29T16:49:00.000Z')).toBe('November 29, 2026');
    expect(formatPostDate('de', 'en', '2026-11-29T23:59:00.000Z')).toBe('29. November 2026');
    expect(postChromeLocale('es-MX')).toBe('es');
    expect(postChromeLocale('pt-PT')).toBe('pt-BR');
    expect(postChromeLocale('ja')).toBe('en');
  });

  it('links X bylines to the X profile and leaves local bylines plain, without an @', () => {
    expect(page({ provider: 'x', authorHandle: 'rico_kahler' })).toContain(
      '<p class=by>By <a href="https://x.com/rico_kahler">@rico_kahler</a> on X · <time',
    );
    const local = page({ provider: 'local' });
    const byline = /<p class=by>.*?<\/p>/.exec(local)?.[0] ?? '';
    expect(byline).toMatch(/^<p class=by>By rico · <time/);
    expect(byline).not.toContain('on X');
    expect(byline).not.toContain('<a');
    expect(local).not.toContain('@rico');
  });

  it('falls back to "Post by ..." without a title, with an @ only for X', () => {
    const html = page({ title: '' });
    expect(html).toContain('<title>Post by rico</title>');
    expect(bodyOf(html)).not.toContain('<h1>');
    expect(page({ title: '', provider: 'x' })).toContain('<title>Post by @rico</title>');
  });

  it('uses stored HTML for migrated posts instead of Markdown', () => {
    const html = page(
      { source: 'legacy-2020' },
      { markdown: '# ignored', bodyHtml: '<p>from 2020</p>' },
    );
    expect(html).toContain('<p>from 2020</p>');
    expect(html).not.toContain('ignored');
  });

  it('is deterministic', () => {
    expect(page()).toBe(page());
  });

  describe('escapes everything that comes from users', () => {
    const attack = `"><script>alert(1)</script><img src=x onerror=alert(2)>'`;

    it('in the title', () => {
      const html = page({ title: attack });
      expect(html).not.toContain('<script>alert');
      expect(html).not.toContain('<img src=x');
      expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
      expect(html).toContain('&quot;&gt;');
    });

    it('in the body', () => {
      const html = page({}, { markdown: attack });
      expect(bodyOf(html)).not.toContain('<script>alert');
      expect(bodyOf(html)).not.toContain('<img');
    });

    it('in the handle and author id', () => {
      for (const provider of ['x', 'local'] as const) {
        const html = page({ authorHandle: attack, authorId: attack, provider, title: '' });
        expect(html).not.toContain('<script>alert');
        expect(html).not.toContain('<img src=x');
        expect(html).toContain('data-author="&quot;&gt;&lt;script&gt;');
      }
    });

    it('in the excerpt, language and site name', () => {
      const html = renderPostPage({
        post: { ...basePost, excerpt: attack, lang: attack },
        content: { markdown: 'x' },
        siteUrl: 'https://longtweet.example',
        siteName: attack,
      });
      expect(html).not.toContain('<script>alert');
      expect(html).not.toContain('<img src=x');
    });
  });

  // The contract (design/DESIGN.md, "The post page budget"):
  //
  // 1. Fixed overhead is what Long Tweet adds to a post: the bytes of the
  //    whole page, minus the bytes of the article's HTML, minus the bytes of
  //    the title for each place the whole title has to be (the <title> and
  //    the <h1>; the preview title, og:title, is capped, so it counts as
  //    overhead). It is at most 4,096 bytes for a plain post in every
  //    supported language at every title length, and at most 5,120 bytes
  //    with the styles a page carries only for formatting its post uses.
  // 2. An English post of 2,000 characters with a title of up to 100
  //    characters is at most 10,240 bytes in all.
  //
  // A cap on the whole page cannot hold for every title: 500 Japanese
  // characters are 1,500 bytes, and the page needs them twice.
  describe('the page budget (design/DESIGN.md, "The post page budget")', () => {
    const FIXED_OVERHEAD_MAX = 4096;
    const FIXED_OVERHEAD_WITH_FORMATTING_MAX = 5120;
    const ENGLISH_TOTAL_MAX = 10240;
    const TITLE_LENGTHS = [0, 65, 91, 200, 500];

    const bytes = (text: string) => new TextEncoder().encode(text).length;

    /** `length` characters of Markdown: `paragraph` repeated, cut to size. */
    function fill(paragraph: string, length: number): string {
      let markdown = '';
      while (Array.from(markdown).length < length) markdown += `${paragraph}\n\n`;
      return Array.from(markdown).slice(0, length).join('');
    }

    /** A title of exactly `length` characters: `seed` repeated, cut to size. */
    function titleOf(seed: string, length: number): string {
      let title = '';
      while (Array.from(title).length < length) title += seed;
      const characters = Array.from(title).slice(0, length);
      // A title never ends in a space (it would be trimmed, and be shorter).
      if (characters.at(-1) === ' ') characters[characters.length - 1] = seed.charAt(0);
      return characters.join('');
    }

    // The four interface languages, and two a post can be written in whose
    // characters take three bytes (Japanese) and two, right to left (Arabic).
    const languages: { lang: string; name: string; titleSeed: string; paragraph: string }[] = [
      {
        lang: 'en',
        name: 'English',
        titleSeed:
          'A long title about static pages and small budgets, and why they matter to readers. ',
        paragraph:
          'Long Tweet renders each post once into a small static page. Readers get it from the CDN, with [a link](https://example.com/some/path) or two.',
      },
      {
        lang: 'es',
        name: 'Spanish',
        titleSeed:
          'Un título largo sobre páginas estáticas y presupuestos pequeños, y por qué importan a quien lee. ',
        paragraph:
          'Long Tweet convierte cada publicación una sola vez en una página estática pequeña. Quien lee la recibe de la red de distribución, con [un enlace](https://example.com/some/path) o dos.',
      },
      {
        lang: 'fr',
        name: 'French',
        titleSeed:
          'Un long titre sur les pages statiques et les petits budgets, et pourquoi ils comptent pour les lecteurs. ',
        paragraph:
          'Long Tweet transforme chaque publication une seule fois en une petite page statique. Les lecteurs la reçoivent du réseau de diffusion, avec [un lien](https://example.com/some/path) ou deux.',
      },
      {
        lang: 'pt-BR',
        name: 'Portuguese',
        titleSeed:
          'Um título longo sobre páginas estáticas e orçamentos pequenos, e por que eles importam para quem lê. ',
        paragraph:
          'O Long Tweet transforma cada publicação uma única vez em uma página estática pequena. Quem lê a recebe da rede de distribuição, com [um link](https://example.com/some/path) ou dois.',
      },
      {
        lang: 'ja',
        name: 'Japanese',
        titleSeed:
          '静的なページと小さな予算について考えたこと、そしてそれがなぜ読者にとって大切なのかを、できるだけ短くまとめました。',
        paragraph:
          'ロングツイートは、それぞれの投稿を一度だけ小さな静的ページにします。読者はその小さなページを配信ネットワークから直接受け取るので、とても速く開きます。',
      },
      {
        lang: 'ar',
        name: 'Arabic',
        titleSeed:
          'عنوان طويل عن الصفحات الثابتة والميزانيات الصغيرة ولماذا تهم القراء في كل مكان. ',
        paragraph:
          'يحوّل لونغ تويت كل منشور مرة واحدة إلى صفحة ثابتة صغيرة. يحصل القراء عليها من شبكة التوزيع، مع [رابط](https://example.com/some/path) أو اثنين.',
      },
    ];

    const formattingHeavy = fill(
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
      2000,
    );

    /** Renders the full page and measures it the way the contract counts. */
    function measure(lang: string, title: string, markdown: string) {
      const html = page(
        {
          title,
          lang,
          excerpt: excerptFromHtml(renderMarkdown(markdown)),
          provider: 'x',
          authorHandle: 'rico_kahler',
          authorId: 'x-987520772',
        },
        { markdown },
      );
      const article = renderPostBody({ markdown });
      // The article and the whole title are in the page as counted.
      expect(html).toContain(`<article>${article}</article>`);
      if (title) {
        expect(html).toContain(`<title>${title}</title>`);
        expect(html).toContain(`<h1>${title}</h1>`);
      } else {
        expect(html).not.toContain('<h1>');
      }
      const fullTitles = title ? 2 : 0;
      return {
        total: bytes(html),
        fixed: bytes(html) - bytes(article) - fullTitles * bytes(title),
        formattingCss: bytes(postCss(article)) - bytes(postCss('')),
        article,
      };
    }

    const plainCases = languages.flatMap((language) =>
      TITLE_LENGTHS.map((length) => ({ ...language, length })),
    );

    it.each(plainCases)(
      'fixed overhead is at most 4,096 bytes: $name, a plain post, title of $length characters',
      ({ lang, titleSeed, paragraph, length }) => {
        const title = titleOf(titleSeed, length);
        const markdown = fill(paragraph, 2000);
        expect(Array.from(title)).toHaveLength(length);
        expect(Array.from(markdown)).toHaveLength(2000);
        const measured = measure(lang, title, markdown);
        // A plain post carries none of the formatting styles.
        expect(measured.formattingCss).toBe(0);
        expect(measured.fixed).toBeLessThanOrEqual(FIXED_OVERHEAD_MAX);
      },
    );

    it('has a Japanese fixture with no one-byte characters, the hardest case for bytes', () => {
      const japanese = languages.find((language) => language.lang === 'ja');
      const text = `${titleOf(japanese?.titleSeed ?? '', 500)}${japanese?.paragraph ?? ''}`;
      expect(bytes(text)).toBe(Array.from(text).length * 3);
    });

    it.each([0, 65, 91, 100])(
      'an English post of 2,000 characters is at most 10,240 bytes in all: title of %i characters',
      (length) => {
        const english = languages[0];
        if (!english) throw new Error('missing fixture');
        const measured = measure(
          'en',
          titleOf(english.titleSeed, length),
          fill(english.paragraph, 2000),
        );
        expect(measured.total).toBeLessThanOrEqual(ENGLISH_TOTAL_MAX);
      },
    );

    it('a post using every kind of formatting: fixed overhead at most 5,120 bytes, 10,240 in all', () => {
      expect(Array.from(formattingHeavy)).toHaveLength(2000);
      const measured = measure('en', 'Every kind of formatting, in one post', formattingHeavy);
      for (const tag of ['<h2', '<ul', '<ol', '<blockquote', '<pre', '<code', '<img', '<table']) {
        expect(measured.article, tag).toContain(tag);
      }
      expect(measured.article).toContain('<hr');
      // Every conditional style is in use: this is the most a page can carry.
      expect(postCss(measured.article)).toBe(POST_CSS);
      expect(measured.formattingCss).toBeGreaterThan(0);
      expect(measured.fixed).toBeLessThanOrEqual(FIXED_OVERHEAD_WITH_FORMATTING_MAX);
      // Without those styles it is a plain page, inside the plain budget.
      expect(measured.fixed - measured.formattingCss).toBeLessThanOrEqual(FIXED_OVERHEAD_MAX);
      expect(measured.total).toBeLessThanOrEqual(ENGLISH_TOTAL_MAX);
    });

    it.each(TITLE_LENGTHS)(
      'the formatting-heavy post stays inside 5,120 bytes of fixed overhead in Japanese and Arabic: title of %i characters',
      (length) => {
        for (const lang of ['ja', 'ar']) {
          const language = languages.find((candidate) => candidate.lang === lang);
          if (!language) throw new Error('missing fixture');
          const measured = measure(lang, titleOf(language.titleSeed, length), formattingHeavy);
          expect(measured.fixed, lang).toBeLessThanOrEqual(FIXED_OVERHEAD_WITH_FORMATTING_MAX);
        }
      },
    );
  });
});

describe('POST_CSS', () => {
  it('is the design stylesheet, minified, with nothing that loads a file', () => {
    expect(POST_CSS).toContain('--rubric:#b4271b');
    // The plain asterisks first, for browsers without the alt-text syntax.
    expect(POST_CSS).toContain("hr::before{content:'* * *';content:'* * *' / ''}");
    expect(POST_CSS).not.toMatch(/url\(|@import|@font-face/);
    expect(POST_CSS.length).toBeLessThan(3000);
  });

  it('gives a page only the prose rules its post uses, in the same order', () => {
    const plain = postCss('<p>Words and <a href="https://example.com">a link</a>.</p>');
    expect(plain).toContain('p,ul,ol,pre,table,blockquote{margin:0 0 1.25em}');
    expect(plain).not.toMatch(/(^|})(h2|ul,ol|li|blockquote|code|pre|img|table|th|hr)[,{:]/);
    expect(plain).toContain('@media print{header,footer{display:none}}');

    const cases: [string, string][] = [
      ['<h2>a</h2>', 'h2{font-size:1.4em}'],
      ['<h6>a</h6>', 'article>:first-child{margin-block-start:0}'],
      ['<ol><li>a</li></ol>', 'li{margin-block:.35em}'],
      ['<blockquote><p>a</p></blockquote>', 'blockquote>:last-child{margin-block-end:0}'],
      ['<p><code>a</code></p>', 'code{padding:.1em .3em}'],
      ['<pre><code>a</code></pre>', 'pre code{padding:0;font-size:1em}'],
      ['<p><img src="/a.png" alt=""></p>', 'img{display:block;'],
      ['<table><tr><td>a</td></tr></table>', 'th{border-color:var(--ink)}'],
      ['<hr>', "hr::before{content:'* * *';"],
    ];
    for (const [html, rule] of cases) {
      expect(plain, rule).not.toContain(rule);
      const css = postCss(html);
      expect(css, html).toContain(rule);
      // A subset of the whole stylesheet: the same rules in the same order.
      let from = 0;
      for (const piece of css.split('}')) {
        const at = POST_CSS.indexOf(piece, from);
        expect(at, piece).toBeGreaterThanOrEqual(0);
        from = at + piece.length;
      }
    }
    // Text is escaped, so words that look like tags add nothing.
    expect(postCss('<p>&lt;table&gt; and &lt;hr&gt;</p>')).toBe(plain);
  });

  it('is used by the page renderer', () => {
    const plain = page({}, { markdown: 'Just words.' });
    expect(plain).not.toContain('border-collapse');
    expect(plain).toContain(`<style>${postCss('<p>Just words.</p>')}</style>`);
    const rich = page({}, { markdown: '| a | b |\n|---|---|\n| 1 | 2 |\n\n---' });
    expect(rich).toContain('border-collapse');
    expect(rich).toContain("hr::before{content:'* * *';content:'* * *' / ''}");
  });

  it('gives the compose preview the same prose rules, scoped', () => {
    const scoped = scopedProseCss('.prose');
    expect(scoped).toContain('.prose>:first-child{margin-block-start:0}');
    expect(scoped).toContain(
      '.prose p,.prose ul,.prose ol,.prose pre,.prose table,.prose blockquote{',
    );
    expect(scoped).toContain('.prose hr::before{');
    expect(scoped).not.toMatch(/(^|[},])(p|h2|a|header|footer|body)[,{]/);
  });
});

describe('text helpers', () => {
  it('turns HTML into plain text', () => {
    expect(htmlToText('<h1>Hi &amp; bye</h1><p>One<br>two</p>')).toBe('Hi & bye One two');
  });

  it('truncates by bytes as well as characters', () => {
    expect(truncateBytes('short', 160, 256)).toBe('short');
    const japanese = truncateBytes('静的なページは小さくて速い。'.repeat(20), 160, 256);
    expect(new TextEncoder().encode(japanese).length).toBeLessThanOrEqual(256);
    expect(japanese.endsWith('…')).toBe(true);
    expect(Array.from(truncateBytes('word '.repeat(60), 160, 256)).length).toBeLessThanOrEqual(160);
  });

  it('truncates on a word boundary', () => {
    expect(truncate('one two three four', 10)).toBe('one two…');
    expect(truncate('short', 10)).toBe('short');
  });
});

describe('renderNotFoundPage', () => {
  it('is a static page in every language with a strict CSP and no script', () => {
    const html = renderNotFoundPage('Long Tweet');
    expect(html).toContain(`content="${NOT_FOUND_CSP}"`);
    expect(html).not.toContain('<script');
    expect(html).toContain('<h1>We could not find that page</h1>');
    expect(html).toContain('<h2>No encontramos esa página</h2>');
    expect(html).toContain('<section lang="fr">');
    expect(html).toContain('<section lang="pt-BR">');
    expect(html).toContain('<a class="b" href="/">Go to the home page</a>');
    expect(html).toContain('<meta name="robots" content="noindex, nofollow">');
  });
});

describe('sanitizeBodyHtml (stored HTML from migrated posts)', () => {
  it('keeps plain article markup', () => {
    const html =
      '<h2>Title</h2><p>Some <strong>bold</strong>, <em>em</em> and <code>code</code>.</p>' +
      '<ul><li>one</li></ul><blockquote><p>q</p></blockquote><pre><code>x &lt; y</code></pre><hr>';
    expect(sanitizeBodyHtml(html)).toBe(
      '<h2>Title</h2><p>Some <strong>bold</strong>, <em>em</em> and <code>code</code>.</p>' +
        '<ul><li>one</li></ul><blockquote><p>q</p></blockquote><pre><code>x &lt; y</code></pre><hr />',
    );
  });

  it.each([
    ['script', '<p>a</p><script>alert(1)</script>', '<p>a</p>'],
    [
      'meta refresh',
      '<meta http-equiv="refresh" content="0;url=https://evil.example"><p>a</p>',
      '<p>a</p>',
    ],
    ['base', '<base href="https://evil.example/"><p>a</p>', '<p>a</p>'],
    [
      'link stylesheet',
      '<link rel="stylesheet" href="https://evil.example/x.css"><p>a</p>',
      '<p>a</p>',
    ],
    ['style element', '<style>body{display:none}</style><p>a</p>', '<p>a</p>'],
    ['iframe', '<iframe src="https://evil.example"></iframe><p>a</p>', '<p>a</p>'],
    ['object and embed', '<object data="x.swf"></object><embed src="x.swf"><p>a</p>', '<p>a</p>'],
    ['svg', '<svg onload="alert(1)"><script>alert(2)</script></svg><p>a</p>', '<p>a</p>'],
    [
      'form',
      '<form action="https://evil.example"><input name="password"><button>Go</button></form>',
      'Go',
    ],
    ['event handlers', '<p onclick="alert(1)" onmouseover="x()">a</p>', '<p>a</p>'],
    ['style and class attributes', '<p style="position:fixed" class="overlay">a</p>', '<p>a</p>'],
  ])('removes %s', (_, input, expected) => {
    expect(sanitizeBodyHtml(input)).toBe(expected);
  });

  it.each([
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    '&#106;avascript:alert(1)',
    ' javascript:alert(1)',
    'vbscript:x',
    'data:text/html,<script>alert(1)</script>',
    '//evil.example/x',
  ])('drops the dangerous link %s', (href) => {
    const html = sanitizeBodyHtml(`<a href="${href}">x</a>`);
    expect(html).not.toContain('href=');
    expect(html).toContain('>x</a>');
  });

  it('turns a first-level heading into a second-level one: the title is the only h1', () => {
    expect(sanitizeBodyHtml('<h1>Section</h1><p>a</p>')).toBe('<h2>Section</h2><p>a</p>');
  });

  it('adds rel to links and keeps safe ones', () => {
    expect(sanitizeBodyHtml('<a href="https://example.com/a?b=1" target="_top">x</a>')).toBe(
      '<a href="https://example.com/a?b=1" rel="noopener nofollow ugc">x</a>',
    );
    expect(sanitizeBodyHtml('<a href="mailto:a@example.com">m</a>')).toContain('href="mailto:');
  });

  it('keeps same-site images and turns other images into links, like the Markdown renderer', () => {
    expect(
      sanitizeBodyHtml('<img src="/load-test-result.png" alt="Load test" onerror="x()">'),
    ).toBe('<img src="/load-test-result.png" alt="Load test" loading="lazy" decoding="async" />');
    expect(sanitizeBodyHtml('<img src="https://example.com/cat.png" alt="a cat">')).toBe(
      '<a href="https://example.com/cat.png" rel="noopener nofollow ugc" class="img">a cat</a>',
    );
    expect(sanitizeBodyHtml('<img src="data:image/png;base64,AAAA" alt="d">')).not.toContain(
      'src=',
    );
    expect(
      sanitizeBodyHtml('<img srcset="https://evil.example/x.png 2x" src="/a.png">'),
    ).not.toContain('srcset');
  });

  it('is applied by the page renderer to stored HTML', () => {
    const html = renderPostPage({
      post: { ...basePost, source: 'legacy-2020' },
      content: {
        markdown: '',
        bodyHtml: '<p>ok</p><script>alert(1)</script><meta http-equiv="refresh" content="0">',
      },
      siteUrl: 'https://longtweet.example',
      siteName: 'Long Tweet',
    });
    expect(bodyOf(html)).toContain('<p>ok</p>');
    expect(bodyOf(html)).not.toContain('alert(1)');
    expect(html.match(/http-equiv="refresh"/g)).toBeNull();
    // The page's own script is the only one.
    expect(html.match(/<script>/g)).toHaveLength(1);
  });
});

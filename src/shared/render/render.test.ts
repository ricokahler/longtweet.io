import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { PostContent, PostRecord } from '../types';
import { renderMarkdown } from './markdown';
import { NOT_FOUND_CSP, renderNotFoundPage } from './not-found-page';
import { POST_CSP, POST_SCRIPT, POST_SCRIPT_HASH, renderPostPage } from './post-page';
import { excerptFromHtml, htmlToText, textDirection, truncate } from './text';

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

function bodyOf(html: string): string {
  return html.slice(html.indexOf('<body>'));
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
    expect(html).toContain('<h1>Title</h1>');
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
    expect(html.startsWith('<!doctype html><html lang="es" dir="ltr">')).toBe(true);
    expect(html).toContain('<title>Hola</title>');
    expect(html).toContain('<h1>Hola</h1>');
    expect(html).toContain('<span>@rico</span>');
    expect(html).toContain('<time datetime="2026-11-29T16:49:00.000Z">2026-11-29</time>');
    expect(html).toContain('<p>Texto.</p>');
  });

  it('sets right-to-left direction for RTL languages', () => {
    expect(page({ lang: 'ar' })).toContain('<html lang="ar" dir="rtl">');
    expect(textDirection('he')).toBe('rtl');
    expect(textDirection('ckb')).toBe('rtl');
    expect(textDirection('ha')).toBe('ltr');
    expect(textDirection('pt-BR')).toBe('ltr');
  });

  it('carries the strict CSP, noindex and no-referrer in meta tags', () => {
    const html = page();
    expect(html).toContain(`<meta http-equiv="Content-Security-Policy" content="${POST_CSP}">`);
    expect(POST_CSP).toBe(
      `default-src 'none'; style-src 'unsafe-inline'; script-src '${POST_SCRIPT_HASH}'; img-src 'self' data:; base-uri 'none'; form-action 'none'`,
    );
    expect(html).toContain('<meta name="robots" content="noindex, nofollow">');
    expect(html).toContain('<meta name="referrer" content="no-referrer">');
    // The CSP meta tag must come before anything it governs.
    expect(html.indexOf('Content-Security-Policy')).toBeLessThan(html.indexOf('<style>'));
  });

  it('pins the CSP hash of its one inline script', () => {
    const hash = `sha256-${createHash('sha256').update(POST_SCRIPT).digest('base64')}`;
    expect(POST_SCRIPT_HASH).toBe(hash);
    const scripts = [...page().matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
    expect(scripts).toEqual([POST_SCRIPT]);
  });

  it('makes no third-party requests and has no external resources', () => {
    const html = page({}, { markdown: '![x](https://evil.example/x.png)' });
    expect(html).not.toMatch(/<(img|script|link)[^>]+(src|href)="https?:/i);
    expect(html).not.toMatch(/<link[^>]+rel="stylesheet"/);
    expect(html).not.toContain('@import');
    expect(html).not.toMatch(/font-face|fonts\.googleapis/);
  });

  it('has Open Graph and Twitter card tags', () => {
    const html = page({ title: 'My title', excerpt: 'About things.' });
    expect(html).toContain('<meta property="og:title" content="My title">');
    expect(html).toContain('<meta property="og:description" content="About things.">');
    expect(html).toContain(
      '<meta property="og:url" content="https://longtweet.example/abc123XYZ">',
    );
    expect(html).toContain('<meta property="og:type" content="article">');
    expect(html).toContain('<meta name="twitter:card" content="summary">');
    expect(html).toContain('<meta name="twitter:title" content="My title">');
  });

  it('has hidden author controls tied to the author id, with share links', () => {
    const html = page({ title: 'Share me' });
    expect(html).toContain(
      '<aside class="author" id="lt-author" data-author="l-author000000001" hidden>',
    );
    expect(html).toContain('href="/posts?delete=abc123XYZ"');
    expect(html).toContain(
      'href="https://x.com/intent/post?text=Share%20me&amp;url=https%3A%2F%2Flongtweet.example%2Fabc123XYZ"',
    );
    expect(html).toContain(
      'href="https://bsky.app/intent/compose?text=Share%20me%20https%3A%2F%2Flongtweet.example%2Fabc123XYZ"',
    );
    expect(html).toContain('Written on Long Tweet');
    expect(html).not.toMatch(/report/i);
  });

  it('uses the author interface language for the page chrome', () => {
    const html = page({ lang: 'en', uiLocale: 'fr' });
    expect(html).toContain('Partager sur X');
    expect(html).toContain('Écrit sur Long Tweet');
    expect(html).toContain('<footer lang="fr">');
  });

  it('links X bylines to the X profile and leaves local bylines plain', () => {
    expect(page({ provider: 'x', authorHandle: 'rico_kahler' })).toContain(
      '<a href="https://x.com/rico_kahler" rel="noopener nofollow ugc">@rico_kahler</a>',
    );
    expect(page({ provider: 'local' })).not.toContain('https://x.com/rico"');
  });

  it('falls back to "Post by @handle" without a title', () => {
    const html = page({ title: '' });
    expect(html).toContain('<title>Post by @rico</title>');
    expect(bodyOf(html)).not.toContain('<h1>');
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
      const html = page({ authorHandle: attack, authorId: attack, provider: 'x' });
      expect(html).not.toContain('<script>alert');
      expect(html).not.toContain('<img src=x');
      expect(html).toContain('data-author="&quot;&gt;&lt;script&gt;');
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

  it('stays under 10 kB for a 2,000-character post, including inline CSS', () => {
    const paragraph =
      'Long Tweet renders each post once into a small static page. Readers get it from the CDN, with [a link](https://example.com/some/path) or two. ';
    let markdown = '## A section\n\n';
    while (markdown.length < 2000) markdown += `${paragraph}\n\n`;
    markdown = markdown.slice(0, 2000);
    const html = page(
      {
        title: 'A reasonably long title for a post about static pages and small budgets',
        excerpt: excerptFromHtml(renderMarkdown(markdown)),
        provider: 'x',
        authorHandle: 'rico_kahler',
        authorId: 'x-987520772',
      },
      { markdown },
    );
    const bytes = new TextEncoder().encode(html).length;
    expect(markdown.length).toBe(2000);
    expect(bytes).toBeLessThan(10 * 1024);
  });
});

describe('text helpers', () => {
  it('turns HTML into plain text', () => {
    expect(htmlToText('<h1>Hi &amp; bye</h1><p>One<br>two</p>')).toBe('Hi & bye One two');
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
    expect(html).toContain('Page not found');
    expect(html).toContain('Página no encontrada');
    expect(html).toContain('Page introuvable');
    expect(html).toContain('Página não encontrada');
    expect(html).toContain('<meta name="robots" content="noindex, nofollow">');
  });
});

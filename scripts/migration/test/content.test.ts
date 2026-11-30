import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import {
  articleToMarkdown,
  classifyImage,
  comparableTextOfHtml,
  markdownToHtml,
  prepareBody,
} from '../transform/content';
import { detectLang } from '../transform/lang';
import { hasNoindex } from '../transform/transform';
import { parseDocument, type Node } from '../legacy/html';

describe('strict allowlist', () => {
  it('keeps everything markdown-it produces', () => {
    const html =
      '<h2>T</h2><p><em>a</em> <strong>b</strong> <s>c</s> <code>d</code><br>\n<a href="https://e.com" title="t">e</a></p>' +
      '<ol start="3"><li>x</li></ol><pre><code class="language-js">1 &lt; 2</code></pre><blockquote><p>q</p></blockquote><hr>' +
      '<table><thead><tr><th style="text-align:right">h</th></tr></thead><tbody><tr><td style="text-align:center">v</td></tr></tbody></table>';
    const out = prepareBody(html, 'aaaaaaaaa').html;
    for (const piece of [
      '<h2>',
      '<em>',
      '<strong>',
      '<s>',
      '<code>',
      '<br />',
      'title="t"',
      'start="3"',
      'class="language-js"',
      '<blockquote>',
      '<hr />',
      'text-align:right',
      'text-align:center',
    ]) {
      assert.ok(out.includes(piece), `${piece} kept in ${out}`);
    }
    assert.ok(out.includes('rel="noopener nofollow ugc"'), 'links get the same rel as new posts');
  });

  it('drops anything else, keeping its text, and never lets script through', () => {
    const out = prepareBody(
      '<p onclick="x()" style="color:red">hi <span class="c">there</span><script>alert(1)</script></p><iframe src="https://x"></iframe><a href="javascript:alert(1)">j</a>',
      'aaaaaaaaa',
    ).html;
    assert.equal(out, '<p>hi there</p><a rel="noopener nofollow ugc">j</a>');
  });

  it('only allows data: images of the types markdown-it allowed', () => {
    const out = prepareBody(
      '<p><img src="data:text/html;base64,PHNjcmlwdD4=" alt="x"></p>',
      'aaaaaaaaa',
    ).html;
    assert.ok(!out.includes('data:text/html'));
  });
});

describe('images', () => {
  it('classifies image sources against the post URL', () => {
    assert.deepEqual(classifyImage('/load-test-result.png', 'abcdefghi'), {
      src: '/load-test-result.png',
      kind: 'site',
      path: '/load-test-result.png',
    });
    assert.equal(classifyImage('lighthouse-vs.jpg', 'abcdefghi').path, '/lighthouse-vs.jpg');
    assert.equal(classifyImage('https://longtweet.io/x.png', 'abcdefghi').path, '/x.png');
    assert.equal(classifyImage('//www.longtweet.io/x.png', 'abcdefghi').kind, 'site');
    assert.equal(classifyImage('https://i.example.com/x.png', 'abcdefghi').kind, 'external');
    assert.equal(classifyImage('data:image/png;base64,AAAA', 'abcdefghi').kind, 'data');
  });

  it('turns external images into links labelled with the alt text, like new posts', () => {
    const { html, images } = prepareBody(
      '<p><img src="https://i.example.com/a.png" alt="A cat" title="t"></p>',
      'abcdefghi',
    );
    assert.equal(
      html,
      '<p><a class="img" href="https://i.example.com/a.png" rel="noopener nofollow ugc">A cat</a></p>',
    );
    assert.deepEqual(images, [{ src: 'https://i.example.com/a.png', kind: 'external' }]);
    // Same markup the new renderer gives a Markdown image.
    assert.equal(markdownToHtml('![A cat](https://i.example.com/a.png)').trim(), html);
  });

  it('keeps site images inline with lazy loading and no referrer', () => {
    const { html } = prepareBody(
      '<p><img src="https://longtweet.io/load-test-result.png" alt="Load"></p>',
      'abcdefghi',
    );
    assert.equal(
      html,
      '<p><img src="/load-test-result.png" alt="Load" referrerpolicy="no-referrer" loading="lazy" decoding="async" /></p>',
    );
  });

  it('compares an image by its alt text, so link and image read the same', () => {
    assert.equal(
      comparableTextOfHtml('<p>a <img src="x.png" alt="pic"> b</p>', 'abcdefghi'),
      'a pic b',
    );
    assert.equal(
      comparableTextOfHtml('<p>a <a class="img" href="x.png">pic</a> b</p>', 'abcdefghi'),
      'a pic b',
    );
  });
});

describe('Markdown conversion', () => {
  it('round-trips through the new renderer with the same words', () => {
    const html =
      '<h1>Head</h1><p>Some <strong>bold</strong>, <em>it</em>, <s>gone</s>, <code>x*y</code> and a <a href="https://e.com/a_b">link_with_underscores</a>.</p>' +
      '<ul><li>one</li><li>two</li></ul><pre><code class="language-py">print("*not emphasis*")\n</code></pre><p>1. not a list, # not a heading</p>';
    const markdown = articleToMarkdown(prepareBody(html, 'aaaaaaaaa').html);
    assert.ok(markdown.includes('```py'));
    assert.ok(markdown.includes('~~gone~~'));
    assert.equal(
      comparableTextOfHtml(markdownToHtml(markdown), 'aaaaaaaaa'),
      comparableTextOfHtml(html, 'aaaaaaaaa'),
    );
  });
});

describe('language detection', () => {
  it('returns BCP 47 tags and und for short text', () => {
    assert.equal(
      detectLang('This is a reasonably long English sentence about migrating posts.').lang,
      'en',
    );
    assert.equal(
      detectLang('هذا نص عربي طويل بما يكفي لاكتشاف اللغة بشكل صحيح في الاختبار.').lang,
      'ar',
    );
    assert.equal(detectLang('ok').lang, 'und');
  });

  it('adds a script subtag when a multi-script language is written in another script', () => {
    const latinSerbian =
      'Ovo je duži tekst na srpskom jeziku koji je napisan latinicom, a ne ćirilicom, da bismo proverili.';
    const r = detectLang(latinSerbian);
    if (r.iso6393 === 'srp') assert.equal(r.lang, 'sr-Latn');
  });
});

describe('robots check', () => {
  it('needs both noindex and nofollow', () => {
    const doc = (meta: string) =>
      parseDocument(`<html><head>${meta}</head></html>`) as unknown as Node;
    assert.equal(hasNoindex(doc('<meta name="robots" content="noindex, nofollow">')), true);
    assert.equal(hasNoindex(doc('<meta name="robots" content="noindex">')), false);
    assert.equal(hasNoindex(doc('')), false);
  });
});

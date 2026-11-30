import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { describe, it } from 'vitest';
import { classifyObject, ROUTE_ID_PATTERN } from '../legacy/parse';
import { LocalSnapshot } from '../snapshot/store';
import { scanSnapshot } from '../legacy/scan';
import { visibleTextOfHtml } from '../legacy/html';
import { decodeStoredBytes, md5, must } from '../util/common';
import { realStoredBytes } from './fixtures/generate';
import { gzipStable, legacyPostHtml, type LegacyPostInput } from './fixtures/legacy-template';
import { REAL_PAGES, SYNTHETIC_POSTS } from './fixtures/synthetic-posts';
import { legacyBucketSnapshot } from './helpers';

// Rico's title contains an em dash; built from its code point to keep the repo free of them.
const TITLE = `longtweet.io ${String.fromCharCode(0x2014)} a use case for on-demand static site generation`;

describe("parser on Rico's real pages", () => {
  it('fixtures are the stored pages, with only third-party X links redacted', () => {
    for (const page of REAL_PAGES) assert.equal(md5(realStoredBytes(page.key)), page.md5);
    const html = gunzipSync(realStoredBytes('qpJncGe8b')).toString('utf8');
    const xLinks = [...html.matchAll(/https?:\/\/(?:twitter|x)\.com\/[^"<> ]*/g)].map((m) => m[0]);
    assert.deepEqual([...new Set(xLinks)].sort(), [
      'https://twitter.com/intent/tweet?text=https%3A%2F%2Flongtweet.io%2FqpJncGe8b',
      'https://twitter.com/ricokahler',
    ]);
  });

  it('reads qpJncGe8b (stored gzipped)', () => {
    const r = classifyObject({ key: 'qpJncGe8b', bytes: realStoredBytes('qpJncGe8b') });
    assert.equal(r.kind, 'post');
    assert.deepEqual(r.warnings, []);
    const p = must(r.post);
    assert.equal(p.id, 'qpJncGe8b');
    assert.equal(p.authorXUserId, '987520772');
    assert.equal(p.authorHandle, 'ricokahler');
    assert.equal(p.title, TITLE);
    assert.equal(p.createdAt, '2020-07-15T05:16:50.753Z');
    assert.equal(p.createdAtSource, 'metadata');
    assert.equal(p.summary, TITLE);
    assert.equal(p.storedGzip, true);
    assert.ok(p.articleHtml.startsWith('<p>How do you make a highly scalable'));
    assert.ok(p.articleHtml.trimEnd().endsWith('There are no plans on monetizing this.</p>'));
    assert.ok(p.articleHtml.includes('<img src="/load-test-result.png" alt="Load test result">'));
    // Header, author controls, byline and footer are not part of the article.
    const text = visibleTextOfHtml(p.articleHtml);
    assert.ok(!text.includes('This is your post'));
    assert.ok(!text.includes('simple ad-free posts'));
    assert.ok(!text.includes('offered ad-free'));
  });

  it('reads 3hiz8afxa (stored as plain HTML) and flags that it is a copy of qpJncGe8b', () => {
    const plain = realStoredBytes('3hiz8afxa');
    assert.deepEqual(
      gunzipSync(realStoredBytes('qpJncGe8b')),
      plain,
      'the two pages are byte copies',
    );
    const r = classifyObject({ key: '3hiz8afxa', bytes: plain });
    assert.equal(r.kind, 'post');
    const p = must(r.post);
    assert.equal(p.id, '3hiz8afxa', 'the URL key is the id, not the embedded one');
    assert.equal(p.embeddedPostId, 'qpJncGe8b');
    assert.equal(p.storedGzip, false);
    assert.deepEqual(r.warnings, ['embedded-id-differs: the page says qpJncGe8b']);
  });
});

describe("fixtures hold no one else's handles", () => {
  // Handles are @mentions and X profile links. Rico's own, and the made-up
  // ones the synthetic posts use, are the only ones allowed.
  const handlesIn = (text: string) => {
    const found = new Set<string>();
    const css = new Set(['media', 'keyframes', 'font-face', 'import', 'supports']);
    for (const m of text.matchAll(/@([A-Za-z0-9_]{1,15})\b/g)) {
      const h = m[1] ?? '';
      // Skip CSS at-rules and e-mail addresses.
      if (!css.has(h.toLowerCase()) && !/[A-Za-z0-9.]$/.test(text.slice(0, m.index))) found.add(h);
    }
    for (const m of text.matchAll(
      /https?:\/\/(?:www\.)?(?:twitter|x)\.com\/([A-Za-z0-9_]{1,15})(?=[/?"#<\s]|$)/g,
    )) {
      const h = m[1] ?? '';
      if (!['intent', 'search', 'i', 'home', 'share'].includes(h)) found.add(h);
    }
    return found;
  };

  it("the real pages mention only Rico's handle", () => {
    for (const page of REAL_PAGES) {
      const html = decodeStoredBytes(realStoredBytes(page.key)).toString('utf8');
      assert.deepEqual([...handlesIn(html)], ['ricokahler'], page.key);
      // The redacted links say nothing about whom they replaced.
      const example = [...html.matchAll(/https:\/\/example\.com\/[^"<> ]*/g)].map((m) => m[0]);
      assert.deepEqual([...new Set(example)].sort(), [
        'https://example.com/link-1',
        'https://example.com/link-2',
        'https://example.com/link-3',
      ]);
    }
  });

  it('every synthetic fixture object mentions only made-up handles', async () => {
    const allowed = new Set(['ricokahler', ...SYNTHETIC_POSTS.map((p) => p.handle)]);
    const dir = await legacyBucketSnapshot();
    const snap = new LocalSnapshot(dir);
    for (const entry of (await snap.readManifest()).keys) {
      const bytes = must(await snap.readObject(entry));
      const text = decodeStoredBytes(bytes).toString('utf8');
      for (const h of handlesIn(text)) assert.ok(allowed.has(h), `${entry.key} mentions @${h}`);
    }
  });
});

describe('parser on synthetic posts', () => {
  for (const s of SYNTHETIC_POSTS) {
    it(`${s.id}: ${s.title || '(no title)'}`, () => {
      const html = legacyPostHtml(s);
      const r = classifyObject({
        key: s.id,
        bytes: s.plain ? Buffer.from(html) : gzipStable(html),
      });
      assert.equal(r.kind, 'post', r.reason);
      const p = must(r.post);
      assert.equal(p.id, s.id);
      assert.equal(p.authorXUserId, s.user);
      assert.equal(p.authorHandle, s.handle);
      assert.equal(p.title, s.title || null);
      assert.equal(p.createdAt, s.createdDate);
      assert.equal(p.embeddedPostId, s.id);
      assert.deepEqual(r.warnings, []);
      assert.ok(ROUTE_ID_PATTERN.test(p.id));
    });
  }

  const find = (id: string) => must(SYNTHETIC_POSTS.find((p) => p.id === id));

  it('keeps the exact title even where <title> lost quotes and tags', () => {
    const s = find('iPlainTxt');
    const r = classifyObject({ key: s.id, bytes: Buffer.from(legacyPostHtml(s)) });
    assert.equal(must(r.post).title, 'He said "hi" <b>& left</b>');
  });

  it('turns a summary that kept HTML tags into plain text', () => {
    const s = find('lSummTag1');
    const r = classifyObject({ key: s.id, bytes: gzipStable(legacyPostHtml(s)) });
    assert.equal(
      must(r.post).summary,
      'bold and italic typed as raw HTML at the start, so the old summary kept the tags & ent',
    );
  });

  it('keeps escaped raw HTML as text, never as markup', () => {
    const s = find('aXk9Tt1Lq');
    const r = classifyObject({ key: s.id, bytes: gzipStable(legacyPostHtml(s)) });
    const html = must(r.post).articleHtml;
    assert.ok(html.includes("&lt;script&gt;alert('x')&lt;/script&gt;"));
    assert.ok(!html.includes('<script>'));
  });
});

describe('classification of everything else', () => {
  const page = (over: Partial<LegacyPostInput> = {}) =>
    legacyPostHtml({
      id: 'mAlformd1',
      user: '42',
      handle: 'someone',
      title: 'T',
      text: 'Body text',
      createdDate: '2020-08-01T00:00:00.000Z',
      ...over,
    });

  it('reports a page with no author id as a malformed post', () => {
    const r = classifyObject({
      key: 'noAuthor1',
      bytes: gzipStable(page({ omit: { authorControls: true } })),
    });
    assert.equal(r.kind, 'malformed-post');
    assert.match(must(r.reason), /no author X user id/);
  });

  it('reports corrupt gzip as a malformed post', () => {
    const r = classifyObject({ key: 'brokenGz1', bytes: gzipStable(page()).subarray(0, 40) });
    assert.equal(r.kind, 'malformed-post');
    assert.match(must(r.reason), /gzip/);
  });

  it('reports an empty object at a post-like key', () => {
    assert.equal(
      classifyObject({ key: 'emptyObj1', bytes: Buffer.alloc(0) }).kind,
      'malformed-post',
    );
  });

  it('reports HTML without post markup at a post-like key', () => {
    const r = classifyObject({
      key: 'notApost1',
      bytes: Buffer.from('<html><body><p>hello</p></body></html>'),
    });
    assert.equal(r.kind, 'malformed-post');
    assert.match(must(r.reason), /no post markup/);
  });

  it('falls back to the byline date, then S3 LastModified, and says so', () => {
    const noMeta = classifyObject({
      key: 'noMeta001',
      bytes: gzipStable(page({ omit: { metadata: true } })),
    });
    assert.equal(must(noMeta.post).createdAt, '2020-08-01T00:00:00.000Z');
    assert.equal(must(noMeta.post).createdAtSource, 'byline');
    assert.ok(noMeta.warnings.some((w) => w.startsWith('created-from-byline')));

    const r = classifyObject({
      key: 'noDate001',
      bytes: Buffer.from(page({ omit: { metadata: true, byline: true } })),
      lastModified: '2020-09-01T00:00:00.000Z',
    });
    const p = must(r.post);
    assert.equal(p.createdAt, '2020-09-01T00:00:00.000Z');
    assert.equal(p.createdAtSource, 's3-last-modified');
    assert.equal(p.authorHandle, 'someone', 'handle from <meta name="author">');
  });

  it('flags ids the new router would not serve', () => {
    const r = classifyObject({ key: 'abc', bytes: Buffer.from(page({ id: 'abc' })) });
    assert.equal(r.kind, 'post');
    assert.ok(r.warnings.some((w) => w.startsWith('id-outside-route-pattern')));
  });

  it('classifies every object in the fixture bucket and drops none', async () => {
    const scan = await scanSnapshot(new LocalSnapshot(await legacyBucketSnapshot()));
    assert.equal(scan.objects.length + scan.unreadable.length, scan.manifest.objectCount);
    const kinds: Record<string, string[]> = {};
    for (const o of scan.objects) (kinds[o.kind] ??= []).push(o.key);
    assert.deepEqual(kinds['spa-index'], ['index.html']);
    assert.deepEqual(kinds['site-file'], [
      'lighthouse-vs.jpg',
      'load-test-result.png',
      'longtweet-network-tab.png',
      'longtweet.js',
      'main.css',
      'post.js',
      'site.webmanifest',
    ]);
    assert.deepEqual(kinds['folder-marker'], ['assets/']);
    assert.deepEqual(kinds['nested-key'], ['assets/nested.txt']);
    assert.equal(kinds.post?.length, SYNTHETIC_POSTS.length + REAL_PAGES.length);
    assert.equal(kinds['malformed-post'], undefined);
  });
});

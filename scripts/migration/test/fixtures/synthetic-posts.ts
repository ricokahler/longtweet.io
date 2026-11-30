/**
 * Synthetic legacy posts. Every author, id and text here is made up; the X
 * user ids are in a range X has not assigned to anyone (above 9.1e18). They cover what real posts contain: titles and no
 * titles, right-to-left text, mixed scripts, emoji, code, tables, links,
 * very long posts, odd handles, renamed and recycled handles.
 */
import type { LegacyPostInput } from './legacy-template';

const kitchenSink = `Intro paragraph with **bold**, *italic*, ~~struck~~ and \`inline code\`.

Raw HTML is escaped: <script>alert('x')</script> and <b>not bold</b> & an ampersand &copy; entity.

# Heading one
## Heading two
### Heading three

> A quote
> over two lines

- first
- second
  - nested
- third

3. three
4. four

\`\`\`js
function hello() {
  return "<b>hi</b>"; // \`\`\` inside a string
}
\`\`\`

    indented code block

| Left | Center | Right |
| :--- | :----: | ----: |
| a    | b      | c     |
| 1    | 2      | 3     |

A hard break follows${'  '}
next line, and a backslash break\\
last line.

Links: [example](https://example.com/path?q=1&r=2 "Example title"), autolinked https://example.org/x and www.example.net, mail person@example.com.

Relative image ![chart](/load-test-result.png) and a data image ![dot](data:image/png;base64,iVBORw0KGgo=).

Remote images ![a remote cat](https://images.example.com/cat.png "Cat") and ![](http://images.example.com/no-alt.png).

Unsafe link [click](javascript:alert(1)) stays as text.

---

Final line with trailing spaces and a tab\tinside.`;

function longText(): string {
  const paragraphs: string[] = [];
  const words = [
    'scalable',
    'static',
    'edge',
    'render',
    'bucket',
    'migration',
    'reader',
    'twitter',
    'page',
    'cache',
  ];
  for (let i = 0; i < 2400; i++) {
    const w = (n: number) => words[(i * 7 + n) % words.length];
    paragraphs.push(
      i % 50 === 0
        ? `## Section ${i / 50 + 1}`
        : `Paragraph ${i}: the ${w(1)} ${w(2)} keeps the ${w(3)} ${w(4)} close to every ${w(5)}, and the ${w(6)} ${w(7)} stays fast for each ${w(8)} of the ${w(9)}.`,
    );
  }
  return paragraphs.join('\n\n');
}

export interface SyntheticPost extends LegacyPostInput {
  /** Store uncompressed, like Rico's 3hiz8afxa. */
  plain?: boolean;
  expectLang: string;
}

export const SYNTHETIC_POSTS: SyntheticPost[] = [
  {
    id: 'aXk9Tt1Lq',
    user: '9100000000000000001',
    handle: 'synthetic_ana',
    title: 'Kitchen sink: every markdown feature',
    text: kitchenSink,
    createdDate: '2020-08-01T10:00:00.000Z',
    expectLang: 'en',
  },
  {
    id: 'bNoTitle7',
    user: '9100000000000000001',
    handle: 'synthetic_ana',
    title: '',
    text: 'A short post without any title, written to check that the default page title is handled.',
    createdDate: '2020-08-15T12:30:00.000Z',
    expectLang: 'en',
  },
  {
    id: 'cArabic3x',
    user: '9100000000000000002',
    handle: 'ara_writer',
    title: 'مرحبا بالعالم: منشور تجريبي',
    text: 'هذا منشور تجريبي مكتوب باللغة العربية من اليمين إلى اليسار. نريد أن نتأكد من أن النص يبقى كما هو بعد النقل إلى النظام الجديد، مع **خط عريض** و [رابط](https://example.com/ar).\n\nفقرة ثانية تحتوي على أرقام 123 وكلمة English في الوسط.',
    createdDate: '2021-03-10T08:15:00.000Z',
    expectLang: 'ar',
  },
  {
    id: 'dUnic0de5',
    user: '9100000000000000003',
    handle: 'nihongo_desu',
    title: '日本語のテスト 🎌',
    text: 'これは日本語で書かれたテスト投稿です。絵文字も含まれています 👩‍👩‍👧‍👦 🏳️‍🌈 と結合文字 é と é。\n\n今日はとても良い天気ですね。私たちは新しいシステムに移行しています。\n\nСтрока по-русски для смешанного текста.',
    createdDate: '2021-12-31T23:59:59.999Z',
    expectLang: 'ja',
  },
  {
    id: 'eL0ngPost',
    user: '9100000000000000004',
    handle: 'longwinded',
    title: 'A very long post',
    text: longText(),
    createdDate: '2022-06-01T00:00:00.000Z',
    expectLang: 'en',
  },
  {
    id: 'fHandle_1',
    user: '9100000000000000005',
    handle: '_',
    title: 'Una publicación en español',
    text: 'Esta es una publicación de prueba escrita en español. Queremos comprobar que el idioma se detecta correctamente y que el texto se conserva sin cambios durante la migración.',
    createdDate: '2020-07-20T16:45:00.000Z',
    expectLang: 'es',
  },
  {
    id: 'g-Dash_Id',
    user: '9100000000000000006',
    handle: 'A_B_c123',
    title: 'Un article en français',
    text: 'Ceci est un article de test écrit en français. Nous voulons vérifier que la langue est détectée correctement et que le texte reste identique après la migration vers le nouveau système.',
    createdDate: '2020-11-11T11:11:11.111Z',
    expectLang: 'fr',
  },
  {
    id: 'hRenamed1',
    user: '9100000000000000001',
    handle: 'ana_renamed',
    title: 'Ein Beitrag auf Deutsch',
    text: 'Dies ist ein Testbeitrag auf Deutsch. Wir möchten prüfen, ob die Sprache richtig erkannt wird und ob der Text nach der Migration in das neue System unverändert bleibt.',
    createdDate: '2023-01-05T09:00:00.000Z',
    expectLang: 'de',
  },
  {
    id: 'iPlainTxt',
    user: '9100000000000000007',
    handle: 'abcdefghijklmno',
    title: 'He said "hi" <b>& left</b>',
    text: 'This page is stored without gzip, like some real legacy pages. Its title has quotes, a tag and an ampersand.',
    createdDate: '2020-09-09T09:09:09.000Z',
    plain: true,
    expectLang: 'en',
  },
  {
    id: 'jDupeOld1',
    user: '9100000000000000008',
    handle: 'Dupe_Handle',
    title: 'Older owner of a handle',
    text: 'This author used the handle first and later changed it, without posting again.',
    createdDate: '2020-10-10T10:10:10.000Z',
    expectLang: 'en',
  },
  {
    id: 'kDupeNew1',
    user: '9100000000000000009',
    handle: 'dupe_handle',
    title: 'Newer owner of a handle',
    text: 'This author took over the same handle years later and wrote a post with it.',
    createdDate: '2024-04-04T04:04:04.000Z',
    expectLang: 'en',
  },
  {
    id: 'lSummTag1',
    user: '9100000000000000010',
    handle: 'tagger',
    title: '',
    text: '<b>bold</b> and <i>italic</i> typed as raw HTML at the start, so the old summary kept the tags & entities.',
    createdDate: '2020-12-24T18:00:00.000Z',
    expectLang: 'en',
  },
  {
    id: 'mPtBr0001',
    user: '9100000000000000011',
    handle: 'luso_123',
    title: 'Uma publicação em português',
    text: 'Esta é uma publicação de teste escrita em português. Queremos verificar se o idioma é detectado corretamente e se o texto permanece igual depois da migração para o novo sistema.',
    createdDate: '2025-05-05T05:05:05.000Z',
    expectLang: 'pt',
  },
  {
    id: 'oEmoji123',
    user: '9100000000000000012',
    handle: '123456',
    title: '',
    text: '🎉🎉🎉 🚀',
    createdDate: '2020-07-16T00:00:01.000Z',
    expectLang: 'und',
  },
];

/** Site files that share the bucket with posts. Tiny stand-ins for the real ones. */
export const SITE_FILES: {
  key: string;
  body: string | Buffer;
  gzip: boolean;
  contentType: string;
}[] = [
  {
    key: 'index.html',
    body: '<!DOCTYPE html><html lang="en"><head><title>longtweet.io</title></head><body><div id="root"></div><script src="/longtweet.js"></script></body></html>',
    gzip: true,
    contentType: 'text/html',
  },
  { key: 'main.css', body: 'body{font-size:18px}', gzip: true, contentType: 'text/css' },
  { key: 'post.js', body: '!function(){}();', gzip: true, contentType: 'text/javascript' },
  { key: 'longtweet.js', body: 'console.log(1);', gzip: true, contentType: 'text/javascript' },
  {
    key: 'load-test-result.png',
    body: Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a5240000000049454e44ae426082',
      'hex',
    ),
    gzip: false,
    contentType: 'image/png',
  },
  {
    key: 'longtweet-network-tab.png',
    body: Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex'),
    gzip: false,
    contentType: 'image/png',
  },
  {
    key: 'lighthouse-vs.jpg',
    body: Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex'),
    gzip: false,
    contentType: 'image/jpeg',
  },
  {
    key: 'site.webmanifest',
    body: '{"name":"longtweet.io"}',
    gzip: false,
    contentType: 'application/manifest+json',
  },
  { key: 'assets/', body: '', gzip: false, contentType: 'application/x-directory' },
  { key: 'assets/nested.txt', body: 'nested', gzip: false, contentType: 'text/plain' },
];

/**
 * Rico's own public post and its plain copy, downloaded from longtweet.io on
 * 2026-11-29. Three links in the article that pointed at other people's X
 * accounts were replaced with example.com/link-1, -2 and -3; everything
 * else is as stored. A test scans every fixture for other handles. One file holds the page gzipped:
 * qpJncGe8b is stored gzipped (the file's bytes), 3hiz8afxa is a byte copy
 * stored as plain HTML (the file unzipped). `md5` pins each stored form.
 */
export const REAL_FILE = 'rico-qpJncGe8b.redacted.html.gz';

export const REAL_PAGES = [
  {
    key: 'qpJncGe8b',
    storedGzip: true,
    md5: '7e9719683c1e9aaad3aec9b046da9130',
    lastModified: '2020-07-15T05:16:52.000Z',
  },
  {
    key: '3hiz8afxa',
    storedGzip: false,
    md5: 'e6d659ee757bec3c0055fb27752d337c',
    lastModified: '2020-07-15T05:18:11.000Z',
  },
] as const;

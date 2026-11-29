// Builds the static mockups in design/mockups from the CSS in design/ and the
// page bodies below. Run: node design/tools/build.mjs
// Each mockup is one self-contained HTML file with its CSS inlined. The only
// outside files are favicon.svg and the three images that belong to the
// sample post.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(root, p), 'utf8');
const out = join(root, 'mockups');
mkdirSync(out, { recursive: true });

function minify(css) {
  return css
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\s+/g, ' ')
    .replace(/\s*([{};,>])\s*/g, '$1')
    .replace(/:\s+/g, ':')
    .replace(/([\s:,(-])0\.(\d)/g, '$1.$2')
    .replace(/;}/g, '}')
    .trim();
}

const tokensCss = read('tokens.css');
const appCss = read('app.css');
const postCssSource = read('post.css');
const postCss = minify(postCssSource);
// The preview uses the post's prose rules, scoped under "article".
const proseCss = minify(postCssSource.split('/* prose:start */')[1].split('/* prose:end */')[0]).replace(
  /([^{}]+)\{([^{}]*)\}/g,
  (_, selectors, body) =>
    selectors
      .split(',')
      .map((sel) => (sel.startsWith('article') ? sel : `article ${sel}`))
      .join(',') + `{${body}}`,
);
const appBundle = minify(tokensCss + appCss) + proseCss;
// For the author view of a post: only the token values, no base layer.
const tokensOnly = tokensCss.split('/* ---- Base layer')[0];
// The post page does not reset box-sizing, so the author bundle does it for its own parts.
const authorBundle = minify(tokensOnly + '.panel, .panel * { box-sizing: border-box; }' + appCss);

const favicon = 'favicon.svg';

const icon = {
  check:
    '<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8.5l3.2 3.2L13 4.5"/></svg>',
  alert:
    '<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.25"/><path d="M8 4.8v3.7M8 11.2v.1"/></svg>',
};

// ---- Interface strings used by the shared header and footer ----------------

const t = {
  en: {
    skip: 'Skip to content',
    signIn: 'Sign in',
    write: 'Write',
    account: 'Account',
    language: 'Language',
    site: 'Site',
    about: 'About',
    terms: 'Terms',
    privacy: 'Privacy',
    source: 'Source code',
    colophon:
      'Long Tweet is free and open source, with no ads, no cookies and no trackers. Made by <a href="https://x.com/ricokahler">@ricokahler</a>.',
  },
  es: {
    skip: 'Saltar al contenido',
    signIn: 'Iniciar sesión',
    write: 'Escribir',
    account: 'Cuenta',
    language: 'Idioma',
    site: 'Sitio',
    about: 'Acerca de',
    terms: 'Términos',
    privacy: 'Privacidad',
    source: 'Código fuente',
    colophon:
      'Long Tweet es gratis y de código abierto, sin anuncios, sin cookies y sin rastreadores. Hecho por <a href="https://x.com/ricokahler">@ricokahler</a>.',
  },
};

const languages = [
  ['en', 'English'],
  ['es', 'Español'],
  ['fr', 'Français'],
  ['pt', 'Português'],
];

function masthead(lang, nav) {
  const s = t[lang];
  const handle = `<a class="nav__link" href="my-posts.html"><span class="nav__handle">@ricokahler</span></a>`;
  const write = `<a class="btn btn--secondary" href="compose-write.html">${s.write}</a>`;
  const items = {
    out: `<a class="nav__link" href="sign-in.html">${s.signIn}</a>`,
    in: handle + write,
    compose: handle,
    none: '',
  }[nav];
  return `<header class="masthead">
  <a class="wordmark" href="home.html" aria-label="Long Tweet"><span class="wordmark__mark" aria-hidden="true">¶</span><span>Long Tweet</span></a>
  ${items ? `<nav class="nav" aria-label="${s.account}">${items}</nav>` : ''}
</header>`;
}

function footer(lang) {
  const s = t[lang];
  const langs = languages
    .map(([code, name]) =>
      code === lang
        ? `<li><span lang="${code}" aria-current="true">${name}</span></li>`
        : `<li><a href="#" lang="${code}" hreflang="${code}">${name}</a></li>`,
    )
    .join('');
  return `<footer class="footer">
  <nav aria-label="${s.language}"><ul class="langs">${langs}</ul></nav>
  <nav aria-label="${s.site}"><ul class="footer__links">
    <li><a href="#">${s.about}</a></li>
    <li><a href="#">${s.terms}</a></li>
    <li><a href="#">${s.privacy}</a></li>
    <li><a href="https://github.com/ricokahler/longtweet.io">${s.source}</a></li>
  </ul></nav>
  <p class="footer__colophon">${s.colophon}</p>
</footer>`;
}

function appPage({ file, lang = 'en', title, nav, main, mainClass = '', script = '' }) {
  const html = `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${title}</title>
<link rel="icon" href="${favicon}">
<style>${appBundle}</style>
</head>
<body>
<a class="skip-link" href="#main">${t[lang].skip}</a>
<div class="page">
${masthead(lang, nav)}
<main class="main${mainClass ? ' ' + mainClass : ''}" id="main">
${main}
</main>
${footer(lang)}
</div>
${script}
</body>
</html>
`;
  writeFileSync(join(out, file), html);
  return [file, html];
}

// ---- Sample content ---------------------------------------------------------

const draftEn = {
  title: 'Long Tweet is getting a refresh',
  markdown: `It has been six years since I put Long Tweet online. In that time people have written here in English, Spanish, French, Portuguese and a handful of other languages.

The site still does one thing: you write something long, you get a short link, and you share it. That part is not changing. **It stays free, with no ads, no cookies and no trackers.**

## What is new

- The interface now comes in English, Español, Français and Português.
- You can see a live preview while you write.
- Drafts save as you type, so a closed tab no longer eats your post.
- You can download all of your posts at any time.

## What stays the same

Every post is still a single small page. One request, a few kilobytes, nothing else.

> If a page is only text, it should load like text.

The code is open source under the MIT license, and it is now much easier to run your own copy.`,
  html: `<p>It has been six years since I put Long Tweet online. In that time people have written here in English, Spanish, French, Portuguese and a handful of other languages.</p>
<p>The site still does one thing: you write something long, you get a short link, and you share it. That part is not changing. <strong>It stays free, with no ads, no cookies and no trackers.</strong></p>
<h2>What is new</h2>
<ul>
<li>The interface now comes in English, Español, Français and Português.</li>
<li>You can see a live preview while you write.</li>
<li>Drafts save as you type, so a closed tab no longer eats your post.</li>
<li>You can download all of your posts at any time.</li>
</ul>
<h2>What stays the same</h2>
<p>Every post is still a single small page. One request, a few kilobytes, nothing else.</p>
<blockquote><p>If a page is only text, it should load like text.</p></blockquote>
<p>The code is open source under the MIT license, and it is now much easier to run your own copy.</p>`,
};

const draftEs = {
  title: 'Long Tweet ahora habla español',
  markdown: `Han pasado seis años desde que puse Long Tweet en línea. Desde entonces aquí se ha escrito en muchos idiomas, no solo en inglés.

Por eso la interfaz ahora también está disponible en español, francés y portugués. **Sigue siendo gratis, sin anuncios, sin cookies y sin rastreadores.**

## Qué hay de nuevo

- Vista previa en vivo mientras escribes.
- Los borradores se guardan solos, así que cerrar la pestaña ya no borra tu texto.
- Puedes descargar todas tus publicaciones cuando quieras.

> Si una página es solo texto, debería cargar como texto.

El código es abierto, con licencia MIT, y ahora es mucho más fácil alojar tu propia copia.`,
};

const count = (s, locale) => new Intl.NumberFormat(locale).format([...s].length);

const langOptions = (selected) =>
  [
    ['en', 'English'],
    ['es', 'Español'],
    ['fr', 'Français'],
    ['pt', 'Português'],
    ['de', 'Deutsch'],
    ['tr', 'Türkçe'],
    ['id', 'Bahasa Indonesia'],
    ['ar', 'العربية'],
  ]
    .map(([c, n]) => `<option value="${c}" lang="${c}"${c === selected ? ' selected' : ''}>${n}</option>`)
    .join('');

const autosize = `<script>
// Mockup only: grow the title and the body to fit the sample draft, like the real editor will.
for (const el of document.querySelectorAll('textarea')) el.style.blockSize = el.scrollHeight + 2 + 'px';
</script>`;

const pages = [];

// ---- Home ---------------------------------------------------------------------

pages.push(
  appPage({
    file: 'home.html',
    title: 'Long Tweet: write long, share the link',
    nav: 'out',
    main: `<h1 class="display">Write long. Share&nbsp;the&nbsp;link.</h1>
<p class="lede">Long Tweet turns a long thought into a small, fast page with a short link you can share on X, Bluesky or anywhere else. It is free, with no ads, no cookies and no trackers.</p>
<div class="actions actions--stack">
  <a class="btn btn--primary btn--lg" href="sign-in.html">Start writing</a>
  <a class="btn btn--secondary btn--lg" href="post.html">Read a sample post</a>
</div>
<p class="fine" style="margin-block-start: var(--space-4)">Free since 2020. No ads, no cookies, no trackers.</p>

<figure class="specimen">
  <div class="specimen__sheet">
    <span class="specimen__url">longtweet.io/8hq2mzp1d</span>
    <p class="specimen__title">Some things take more than 280 characters</p>
    <p class="by">By @ricokahler on X · November 29, 2026</p>
    <p class="specimen__text">An apology. A thank you. A long answer to a short question. Some things do not fit in a post, and a thread chops them into pieces.</p>
    <p class="specimen__text">So write it once, in full, on a page that is nothing but your words. No sidebar, no pop-ups, no banner asking about cookies. Then share the link and get on with your day.</p>
  </div>
  <figcaption>A post is one quiet page. One request, a few kilobytes, nothing else.</figcaption>
</figure>

<h2 class="heading">What you get</h2>
<dl class="principles">
  <div><dt>Free, and staying free</dt><dd>No plans, no upsells, no ads. It costs very little to run, so there is nothing to sell you.</dd></div>
  <div><dt>No cookies, no trackers</dt><dd>No analytics and no cookie banner. A post page makes one request and then it is done.</dd></div>
  <div><dt>Unlisted, always</dt><dd>There are no feeds, profiles or search here. Only people with the link can read a post.</dd></div>
  <div><dt>Small and fast</dt><dd>Each post is one static page under 10 kB. It opens right away, even on a slow connection.</dd></div>
  <div><dt>Yours to keep</dt><dd>Download all of your posts as Markdown whenever you like. Delete any of them at any time.</dd></div>
  <div><dt>Open source</dt><dd>MIT licensed. Read the code, suggest a fix, or run your own copy.</dd></div>
</dl>

<h2 class="heading">How it works</h2>
<ol class="steps">
  <li><strong>Sign in</strong><span>Use your X account. Long Tweet never posts for you.</span></li>
  <li><strong>Write</strong><span>Plain text or Markdown, with a live preview. Your draft saves as you type.</span></li>
  <li><strong>Publish and share</strong><span>You get a short link like <span class="mono">longtweet.io/3hiz8afxa</span>. Share it on X, Bluesky or anywhere you like.</span></li>
</ol>

<h2 class="heading">Run your own</h2>
<p class="copy">Long Tweet is open source and made to be easy to host yourself, with local accounts so you do not need X at all.</p>
<div class="actions actions--stack">
  <a class="btn btn--secondary" href="https://github.com/ricokahler/longtweet.io">Read the self-hosting guide</a>
</div>`,
  }),
);

// ---- Sign in --------------------------------------------------------------------

pages.push(
  appPage({
    file: 'sign-in.html',
    title: 'Sign in · Long Tweet',
    nav: 'none',
    main: `<div style="max-inline-size: 24rem">
<h1 class="title">Sign in</h1>
<p class="copy">Sign in to write a post or to manage the ones you have published.</p>

<a class="btn btn--primary btn--lg btn--block" href="compose-write.html">Continue with X</a>
<p class="fine" style="margin-block-start: var(--space-3)">Long Tweet never posts for you. You decide what to share and when.</p>

<p class="divider">or</p>

<form action="compose-write.html">
  <h2 class="label" style="margin: 0 0 var(--space-4); font-size: var(--text-md)">Use a local account</h2>
  <div class="field">
    <label class="label" for="username">Username</label>
    <input class="input" id="username" name="username" type="text" autocomplete="username" autocapitalize="none" spellcheck="false">
  </div>
  <div class="field">
    <label class="label" for="password">Password</label>
    <input class="input" id="password" name="password" type="password" autocomplete="current-password">
  </div>
  <button class="btn btn--secondary btn--lg btn--block" type="submit">Sign in</button>
</form>
<p class="meta" style="margin-block-start: var(--space-4)">New here? <a href="#">Create a local account</a></p>
<p class="fine" style="margin-block-start: var(--space-5)">Local accounts live only on this copy of Long Tweet. They are for self-hosted sites and previews.</p>
</div>`,
  }),
);

// ---- Compose ----------------------------------------------------------------------

function compose({ file, lang, view, s, draft, selectedLang }) {
  const tabs = `<div class="tabs" role="tablist" aria-label="${s.tabsLabel}">
  <button class="tab" type="button" role="tab" id="tab-write" aria-controls="pane" aria-selected="${view === 'write'}"${view === 'write' ? '' : ' tabindex="-1"'}>${s.write}</button>
  <button class="tab" type="button" role="tab" id="tab-preview" aria-controls="pane" aria-selected="${view === 'preview'}"${view === 'preview' ? '' : ' tabindex="-1"'}>${s.preview}</button>
</div>`;
  const bar = `<div class="editor__bar">
    <p class="status" role="status">${icon.check}<span>${s.saved}</span></p>
    <p class="count">${s.count(draft.markdown)}</p>
  </div>`;
  const pane =
    view === 'write'
      ? `<div class="editor" id="pane" role="tabpanel" aria-labelledby="tab-write">
  <label class="visually-hidden" for="title">${s.titleLabel}</label>
  <textarea class="editor__title" id="title" rows="1" placeholder="${s.titleLabel}">${draft.title}</textarea>
  <label class="visually-hidden" for="body">${s.bodyLabel}</label>
  <textarea class="editor__body" id="body" placeholder="${s.bodyPlaceholder}" lang="${selectedLang}">${draft.markdown}</textarea>
  ${bar}
</div>`
      : `<div class="editor" id="pane" role="tabpanel" aria-labelledby="tab-preview">
  <div class="editor__preview" lang="${selectedLang}">
    <h2 class="post-title">${draft.title}</h2>
    <p class="by">${s.byline}</p>
    <article>${draft.html}</article>
  </div>
  ${bar}
</div>`;
  return appPage({
    file,
    lang,
    title: s.pageTitle,
    nav: 'compose',
    mainClass: 'main--compose',
    script: view === 'write' ? autosize : '',
    main: `<h1 class="visually-hidden">${s.heading}</h1>
${tabs}
${pane}
<details class="help">
  <summary>${s.help}</summary>
  <table class="help__table">
    <tbody>
      ${s.helpRows.map(([a, b]) => `<tr><th scope="row">${a}</th><td>${b}</td></tr>`).join('\n      ')}
    </tbody>
  </table>
</details>
<div class="publish">
  <div class="field">
    <label class="label" for="lang">${s.langLabel}</label>
    <span class="select-wrap"><select class="select" id="lang">${langOptions(selectedLang)}</select></span>
  </div>
  <button class="btn btn--primary btn--lg" type="button">${s.publish}</button>
</div>
<p class="fine" style="margin-block-start: var(--space-4)">${s.note}</p>`,
  });
}

const composeEn = {
  pageTitle: 'New post · Long Tweet',
  heading: 'New post',
  tabsLabel: 'Editor view',
  write: 'Write',
  preview: 'Preview',
  saved: 'Draft saved on this device',
  count: (md) => `${count(md, 'en')} characters`,
  titleLabel: 'Title (optional)',
  bodyLabel: 'Post',
  bodyPlaceholder: 'Write your post…',
  byline: 'By @ricokahler on X · November 29, 2026',
  help: 'Formatting help',
  helpRows: [
    ['A blank line', 'starts a new paragraph'],
    ['**bold** and _italic_', '<strong>bold</strong> and <em>italic</em>'],
    ['## Heading', 'a section heading'],
    ['&gt; Quote', 'a quotation'],
    ['- Item', 'a list item'],
    ['[text](https://…)', 'a link'],
    ['&#96;code&#96;', 'inline code'],
  ],
  langLabel: 'Post language',
  publish: 'Publish',
  note: 'Publishing gives you an unlisted link. Nothing goes to X until you share it yourself.',
};

const composeEsStrings = {
  pageTitle: 'Nueva publicación · Long Tweet',
  heading: 'Nueva publicación',
  tabsLabel: 'Vista del editor',
  write: 'Escribir',
  preview: 'Vista previa',
  saved: 'Borrador guardado en este dispositivo',
  count: (md) => `${count(md, 'es')} caracteres`,
  titleLabel: 'Título (opcional)',
  bodyLabel: 'Publicación',
  bodyPlaceholder: 'Escribe tu publicación…',
  byline: 'Por @ricokahler en X · 29 de noviembre de 2026',
  help: 'Ayuda de formato',
  helpRows: [
    ['Una línea en blanco', 'empieza un párrafo nuevo'],
    ['**negrita** y _cursiva_', '<strong>negrita</strong> y <em>cursiva</em>'],
    ['## Título', 'un título de sección'],
    ['&gt; Cita', 'una cita'],
    ['- Elemento', 'un elemento de lista'],
    ['[texto](https://…)', 'un enlace'],
    ['&#96;código&#96;', 'código en línea'],
  ],
  langLabel: 'Idioma de la publicación',
  publish: 'Publicar',
  note: 'Al publicar obtienes un enlace no listado. No se publica nada en X hasta que tú lo compartas.',
};

pages.push(compose({ file: 'compose-write.html', lang: 'en', view: 'write', s: composeEn, draft: draftEn, selectedLang: 'en' }));
pages.push(compose({ file: 'compose-preview.html', lang: 'en', view: 'preview', s: composeEn, draft: draftEn, selectedLang: 'en' }));
pages.push(compose({ file: 'compose-es.html', lang: 'es', view: 'write', s: composeEsStrings, draft: draftEs, selectedLang: 'es' }));

// ---- My posts -------------------------------------------------------------------------

const myPosts = [
  ['How to run your own copy of Long Tweet', 'November 18, 2026', '8hq2mzp1d', 'English', false],
  ['Long Tweet ahora habla español', 'November 12, 2026', 'k2m8vq4tz', 'Español', false],
  ['Why this site has no cookie banner', 'October 30, 2026', 'w7c3nd9xa', 'English', false],
  ['Small fix today: very long links in posts now wrap on small screens instead of pushing the page sideways…', 'October 2, 2026', 'p4t9bx2rj', 'English', true],
  ['longtweet.io — a use case for on-demand static site generation', 'July 15, 2020', '3hiz8afxa', 'English', false],
];

pages.push(
  appPage({
    file: 'my-posts.html',
    title: 'My posts · Long Tweet',
    nav: 'in',
    main: `<h1 class="title">My posts</h1>
<p class="meta">Signed in as @ricokahler on X. Every post here is unlisted: only people with the link can read it.</p>

<section class="panel panel--private" aria-labelledby="draft-title" style="margin-block-start: var(--space-5)">
  <h2 class="panel__title" id="draft-title">You have a draft</h2>
  <p class="panel__text">“Long Tweet is getting a refresh”. Saved 2 hours ago on this device.</p>
  <div class="actions actions--stack panel__actions">
    <a class="btn btn--primary" href="compose-write.html">Keep writing</a>
    <button class="btn btn--quiet" type="button">Discard draft</button>
  </div>
</section>

<ul class="postlist">
${myPosts
  .map(
    ([title, date, id, language, untitled]) => `  <li class="postlist__item"><a class="postlist__link" href="post-author.html">
    <span class="postlist__title${untitled ? ' postlist__title--untitled' : ''}">${title}</span>
    <span class="postlist__meta"><span>${date}</span><span class="mono">longtweet.io/${id}</span><span>${language}</span></span>
  </a></li>`,
  )
  .join('\n')}
</ul>

<h2 class="heading">Your account</h2>
<p class="meta" style="margin-block-end: var(--space-4)">Your posts are yours. Download them all as a .zip of Markdown files, one file per post.</p>
<div class="actions actions--stack">
  <button class="btn btn--secondary" type="button">Download my posts</button>
  <button class="btn btn--quiet" type="button">Sign out</button>
</div>`,
  }),
);

// ---- States and small components ----------------------------------------------------------

pages.push(
  appPage({
    file: 'states.html',
    title: 'States and small components · Long Tweet',
    nav: 'in',
    main: `<h1 class="visually-hidden">States and small components</h1>

<p class="sheet-label">Empty: my posts</p>
<div class="empty">
  <h2 class="empty__title">Nothing here yet</h2>
  <p class="copy">When you publish a post, it shows up here with its link.</p>
  <a class="btn btn--primary" href="compose-write.html">Write your first post</a>
</div>

<p class="sheet-label">Not found</p>
<div>
  <h2 class="title">We could not find that page</h2>
  <p class="copy">The author may have deleted this post, or the link may have a typo. Posts are unlisted, so there is no list to look through.</p>
  <a class="btn btn--secondary" href="home.html">Go to the home page</a>
</div>

<p class="sheet-label">Post deleted</p>
<div>
  <h2 class="title">Your post is deleted</h2>
  <p class="copy">The link no longer works. If you shared it on X or Bluesky, those posts are still there, so you may want to remove them too.</p>
  <div class="actions actions--stack">
    <a class="btn btn--primary" href="compose-write.html">Write a new post</a>
    <a class="btn btn--quiet" href="my-posts.html">Back to my posts</a>
  </div>
</div>

<p class="sheet-label">Error panel</p>
<div class="panel panel--error" role="alert">
  <h2 class="panel__title">We could not publish your post</h2>
  <p class="panel__text">Your draft is safe on this device. Check your connection and try again.</p>
  <div class="actions panel__actions"><button class="btn btn--secondary" type="button">Try again</button></div>
</div>

<p class="sheet-label">Inline status</p>
<div class="stack">
  <div class="editor__bar" style="border: var(--border) solid var(--rule); border-radius: var(--radius-md)">
    <p class="status" role="status"><span>Saving…</span></p><p class="count">1,014 characters</p>
  </div>
  <div class="editor__bar" style="border: var(--border) solid var(--rule); border-radius: var(--radius-md)">
    <p class="status" role="status">${icon.check}<span>Draft saved on this device</span></p><p class="count">1,014 characters</p>
  </div>
  <div class="editor__bar" style="border: var(--border) solid var(--rule); border-radius: var(--radius-md)">
    <p class="status status--error" role="status">${icon.alert}<span>Draft not saved. Copy your text somewhere safe.</span></p><p class="count">1,014 characters</p>
  </div>
  <div class="editor__bar" style="border: var(--border) solid var(--rule); border-radius: var(--radius-md)">
    <p class="status" role="status">${icon.check}<span>Draft saved on this device</span></p><p class="count status--error">300,412 of 300,000 characters</p>
  </div>
</div>

<p class="sheet-label">Toast</p>
<div class="stack">
  <div class="toast toast--static" role="status"><span>Link copied</span><button class="toast__close" type="button">Close</button></div>
  <div class="toast toast--static" role="status"><span>Signed out</span><button class="toast__close" type="button">Close</button></div>
</div>

<p class="sheet-label">Field error: sign in</p>
<div style="max-inline-size: 24rem">
  <div class="field">
    <label class="label" for="s-username">Username</label>
    <input class="input" id="s-username" type="text" value="rico">
  </div>
  <div class="field">
    <label class="label" for="s-password">Password</label>
    <input class="input" id="s-password" type="password" value="longtweet" aria-invalid="true" aria-describedby="s-password-error">
    <p class="field-error" id="s-password-error">${icon.alert}<span>That username and password do not match. Try again.</span></p>
  </div>
  <div class="field">
    <label class="label" for="s-new">Choose a password</label>
    <input class="input" id="s-new" type="password" aria-describedby="s-new-hint">
    <p class="hint" id="s-new-hint">At least 10 characters. A short sentence works well.</p>
  </div>
</div>

<p class="sheet-label">Confirm: publish</p>
<div class="dialog dialog--static" role="dialog" aria-labelledby="d-publish">
  <h2 class="dialog__title" id="d-publish">Publish this post?</h2>
  <p class="dialog__text">Anyone with the link will be able to read it. It will not appear in any feed or search here, and you can delete it at any time.</p>
  <div class="actions actions--end actions--stack">
    <button class="btn btn--secondary" type="button">Keep writing</button>
    <button class="btn btn--primary" type="button">Publish</button>
  </div>
</div>

<p class="sheet-label">Confirm: delete</p>
<div class="dialog dialog--static" role="dialog" aria-labelledby="d-delete">
  <h2 class="dialog__title" id="d-delete">Delete this post?</h2>
  <p class="dialog__text">The link will stop working for everyone. This cannot be undone. Anything you shared on X or Bluesky stays there.</p>
  <div class="actions actions--end actions--stack">
    <button class="btn btn--secondary" type="button">Keep the post</button>
    <button class="btn btn--danger-solid" type="button">Delete post</button>
  </div>
</div>

<p class="sheet-label">Buttons</p>
<div class="stack">
  <div class="actions">
    <button class="btn btn--primary" type="button">Primary</button>
    <button class="btn btn--secondary" type="button">Secondary</button>
    <button class="btn btn--quiet" type="button">Quiet</button>
    <button class="btn btn--danger" type="button">Delete</button>
  </div>
  <div class="actions">
    <button class="btn btn--primary" type="button" disabled>Publish</button>
    <button class="btn btn--primary" type="button" aria-busy="true" aria-disabled="true">Publishing…</button>
    <button class="btn btn--primary btn--lg" type="button">Large</button>
  </div>
</div>`,
  }),
);

// ---- Post pages (the production shape: one small file) ----------------------------------------

const sampleArticle = read('tools/sample-post.html').trim();

function postPage({ file, lang = 'en', title, description, byline, article, shareUrl, beforeTitle = '', extraStyle = '' }) {
  const url = encodeURIComponent(`https://${shareUrl}`);
  // Optional tags (head, body, the closing html) are left out on purpose: every byte counts here.
  const html = `<!doctype html>
<html lang="${lang}">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<meta name="description" property="og:description" content="${description}">
<meta property="og:title" content="${title}">
<meta name="twitter:card" content="summary">
<link rel="icon" href="${favicon}">
<style>${postCss}</style>${extraStyle}
<header><a class="w" href="home.html" aria-label="Long Tweet"><b>¶</b> Long Tweet</a><a class="b" href="compose-write.html">Write</a></header>
<main>${beforeTitle}
<h1>${title}</h1>
<p class="by">${byline}</p>
<article>${article}</article>
</main>
<footer>
<p class="s"><a class="b" href="https://x.com/intent/post?url=${url}">Share on X</a><a class="b" href="https://bsky.app/intent/compose?text=${url}">Share on Bluesky</a></p>
<p>Published with Long Tweet. Free, with no ads, no cookies and no trackers.</p>
<p><a href="#">About</a><a href="#">Privacy</a></p>
</footer>
<script>try{localStorage.token&&import("/author.js")}catch(e){}</script>
`;
  writeFileSync(join(out, file), html);
  return [file, html];
}

const ricoPost = {
  title: 'longtweet.io — a use case for on-demand static site generation',
  description:
    'How do you make a highly scalable, highly performant blogging service for as little server cost as possible? On-demand static site generation.',
  byline: 'By <a href="https://x.com/ricokahler">@ricokahler</a> on X · <time datetime="2020-07-15">July 15, 2020</time>',
  article: sampleArticle,
  shareUrl: 'longtweet.io/3hiz8afxa',
};

pages.push(postPage({ file: 'post.html', ...ricoPost }));

const authorControls = `
<aside class="panel panel--private" aria-labelledby="yours" style="margin-block-end:2.5rem">
  <h2 class="panel__title" id="yours">This is your post</h2>
  <p class="panel__text">Only you can see this box. The post is unlisted: only people with the link can read it.</p>
  <div class="linkbox">
    <span class="linkbox__url">longtweet.io/3hiz8afxa</span>
    <button class="btn btn--primary" type="button">Copy link</button>
  </div>
  <div class="actions panel__actions">
    <a class="btn btn--secondary" href="#">Share on X</a>
    <a class="btn btn--secondary" href="#">Share on Bluesky</a>
    <button class="btn btn--danger actions__push" type="button">Delete</button>
  </div>
</aside>`;

pages.push(
  postPage({
    file: 'post-author.html',
    ...ricoPost,
    beforeTitle: authorControls,
    // In production this arrives with /author.js, only for the signed-in author.
    extraStyle: `\n<style data-mockup="author bundle, loaded on demand in production">${authorBundle}</style>`,
  }),
);

const elementsArticle = `<p>This post exists to show every kind of formatting a writer can use, and to prove the page holds up when the title, the handle and the words get long. The measure stays between 65 and 72 characters, so the eye never has to travel far.</p>
<p>Links look like <a href="#">this link to somewhere useful</a>. You can use <strong>bold</strong> for weight, <em>italic</em> for voice, and <code>inline code</code> for anything a reader might type. A very long address such as https://example.com/a/very/long/path/that-keeps-going/and-going/until-it-has-to-wrap wraps instead of pushing the page sideways.</p>
<h2>A second-level heading that is long enough to wrap onto two lines on a phone</h2>
<p>Paragraphs sit a comfortable distance apart. Headings sit closer to the text they introduce than to the text they follow.</p>
<blockquote><p>A quotation gets a thin red rule and nothing else. No giant quote marks, no gray box.</p><p>It can run to more than one paragraph.</p></blockquote>
<h3>A third-level heading</h3>
<ul>
<li>A short item.</li>
<li>A longer item that runs past the end of the line so you can see how the second line aligns under the first.</li>
<li>An item with a nested list:
<ul><li>Nested once.</li><li>Still easy to follow.</li></ul></li>
</ul>
<ol>
<li>Sign in.</li>
<li>Write.</li>
<li>Publish and share.</li>
</ol>
<pre><code>// Code keeps its spacing and scrolls sideways instead of wrapping.
export async function publish(post) {
  const page = render(post);            // one small static page
  await bucket.put(post.id, page);
  return 'https://longtweet.io/' + post.id;
}</code></pre>
<hr>
<p>A section break is three asterisks, the way a printed book does it.</p>
<table>
<thead><tr><th>Language</th><th>Write</th><th>Preview</th><th>Publish</th></tr></thead>
<tbody>
<tr><td>English</td><td>Write</td><td>Preview</td><td>Publish</td></tr>
<tr><td>Español</td><td>Escribir</td><td>Vista previa</td><td>Publicar</td></tr>
<tr><td>Français</td><td>Écrire</td><td>Aperçu</td><td>Publier</td></tr>
<tr><td>Português</td><td>Escrever</td><td>Pré-visualização</td><td>Publicar</td></tr>
</tbody>
</table>
<h4>A fourth-level heading</h4>
<p>Anything deeper than this is set the same way. A post is a letter, not a manual.</p>`;

pages.push(
  postPage({
    file: 'post-elements.html',
    title: 'A formatting sample with a deliberately long title and one Donaudampfschifffahrtsgesellschaftskapitän',
    description: 'Every kind of formatting a Long Tweet post can use, on one page.',
    byline: 'By maria-fernanda.gonzalez-rodriguez_de_la_torre · <time datetime="2026-11-29">November 29, 2026</time>',
    article: elementsArticle,
    shareUrl: 'longtweet.io/x9d2kfm7q',
  }),
);

// ---- Report -----------------------------------------------------------------------------------

const kb = (n) => (n / 1000).toFixed(2).padStart(6) + ' kB';
console.log('file'.padEnd(24), 'html'.padStart(9), 'gzip'.padStart(9));
for (const [file, html] of pages) {
  const raw = Buffer.byteLength(html);
  console.log(file.padEnd(24), kb(raw), kb(gzipSync(html, { level: 9 }).length));
}
// The post template is everything on post.html that is not the post's own words.
const postHtml = pages.find(([file]) => file === 'post.html')[1];
const own = 3 * Buffer.byteLength(ricoPost.title) + Buffer.byteLength(ricoPost.description) + Buffer.byteLength(ricoPost.article);
const template = postHtml.replace(ricoPost.article, '').replaceAll(ricoPost.title, '').replace(ricoPost.description, '');
console.log('\npost.html:', Buffer.byteLength(postHtml), 'bytes, of which the post itself is', own);
console.log('post template:', Buffer.byteLength(template), 'bytes,', gzipSync(template, { level: 9 }).length, 'gzipped');
console.log('post.css minified:', Buffer.byteLength(postCss), 'bytes');
console.log('app bundle minified:', Buffer.byteLength(appBundle), 'bytes');

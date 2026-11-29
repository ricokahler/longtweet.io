// The stylesheet of a published post (design/post.css, see design/DESIGN.md,
// "The post page budget"). It is minified and inlined into every post page,
// so every byte here is paid by every reader. The template budget (all of a
// post page that is not the post's own words) is tested in render.test.ts.
//
// - It carries its own small copy of the tokens it needs, with the same names
//   and values as src/web/styles/tokens.css (a test keeps them in sync).
// - Selectors are bare element names on purpose. The page has a fixed, tiny
//   structure (header, main > h1 + p.by + article, footer).
// - The rules between "prose:start" and "prose:end" style the rendered
//   Markdown. The compose preview uses the same rules, scoped under .prose
//   (PROSE_CSS below, built into the app by vite.config.ts), so the preview
//   is the post.

const SOURCE = `
:root {
  color-scheme: light dark;
  --paper: #fbfaf7;
  --paper-tint: #f1eee7;
  --ink: #1d1b17;
  --ink-2: #4f4b43;
  --rule: #ddd9cf;
  --line: #8a8578;
  --rubric: #b4271b;
  --font-sans: system-ui, sans-serif;
  --font-mono: ui-monospace, Menlo, Consolas, monospace;
}

@media (prefers-color-scheme: dark) {
  :root {
    --paper: #171613;
    --paper-tint: #262420;
    --ink: #ede9e0;
    --ink-2: #c6c1b5;
    --rule: #36332e;
    --line: #7c776c;
    --rubric: #ff9a85;
  }
}

html {
  -webkit-text-size-adjust: 100%;
}

/* The body is the column: 33em of reading text plus the gutters. */
body {
  max-inline-size: 33em;
  margin: 0 auto;
  padding: 0 1.25rem;
  background: var(--paper);
  color: var(--ink);
  font: clamp(1.125rem, 1.05rem + 0.32vw, 1.25rem)/1.6 'Iowan Old Style', 'Palatino Linotype', 'Noto Serif', P052, serif;
  overflow-wrap: break-word;
}

/* Links keep the text color and get a thin rubric underline. Longhand
   properties on purpose: older Safari drops the shorthand. */
a {
  color: inherit;
  text-decoration-color: var(--rubric);
  text-decoration-thickness: 0.08em;
  text-underline-offset: 0.2em;
}

a:hover {
  color: var(--rubric);
}

:focus-visible {
  outline: 2px solid var(--ink);
  outline-offset: 2px;
}

/* Masthead: the nameplate and one quiet way in. */
header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  padding-block: 0.75rem;
  border-block-end: 1px solid var(--ink);
}

/* The padding makes the nameplate a 44px touch target. */
.w {
  padding-block: 0.5rem;
  font-weight: 700;
  font-size: 1.125rem;
  text-decoration: none;
}

.w b {
  color: var(--rubric);
}

/* Small outlined button: "Write" in the masthead, the share links below. */
.b {
  display: inline-flex;
  align-items: center;
  min-block-size: 2.75rem;
  padding: 0 1rem;
  border: 1px solid var(--line);
  border-radius: 4px;
  font: 600 0.9375rem var(--font-sans);
  text-decoration: none;
}

/* The space above the title lives on main, so a post without a title
   still starts the same distance below the masthead. */
main {
  padding-block-start: 2.5rem;
}

h1 {
  margin: 0 0 0.75rem;
  font-size: clamp(1.75rem, 1.4rem + 1.6vw, 2.5rem);
  line-height: 1.12;
  letter-spacing: -0.01em;
  text-wrap: balance;
}

.by,
footer {
  color: var(--ink-2);
  font: 0.9375rem/1.5 var(--font-sans);
}

.by {
  margin: 0 0 2rem;
}

/* prose:start */
article > :first-child {
  margin-block-start: 0;
}

p,
ul,
ol,
pre,
table,
blockquote {
  margin: 0 0 1.25em;
}

h2,
h3,
h4,
h5,
h6 {
  margin: 2em 0 0.5em;
  font-size: 1em;
  line-height: 1.25;
}

h2 {
  font-size: 1.4em;
}

h3 {
  font-size: 1.15em;
}

ul,
ol {
  padding-inline-start: 1.4em;
}

li {
  margin-block: 0.35em;
}

li > ul,
li > ol {
  margin: 0;
}

blockquote {
  margin-inline: 0;
  padding-inline-start: 1.1em;
  border-inline-start: 2px solid var(--rubric);
}

blockquote > :last-child {
  margin-block-end: 0;
}

code,
pre {
  border-radius: 4px;
  background: var(--paper-tint);
  font-family: var(--font-mono);
  font-size: 0.85em;
}

code {
  padding: 0.1em 0.3em;
}

pre {
  padding: 1em;
  overflow: auto;
  line-height: 1.5;
}

pre code {
  padding: 0;
  font-size: 1em;
}

img {
  display: block;
  max-inline-size: 100%;
  block-size: auto;
  margin: auto;
  border-radius: 4px;
}

table {
  display: block;
  overflow: auto;
  border-collapse: collapse;
  font-size: 0.9em;
}

th,
td {
  padding: 0.4em 0.8em;
  border-block-end: 1px solid var(--rule);
  text-align: start;
}

th {
  border-color: var(--ink);
}

/* A section break is a dinkus, three asterisks, like in a printed book. */
hr {
  margin: 2em 0;
  border: 0;
  overflow: visible;
  color: var(--ink-2);
  text-align: center;
  word-spacing: 0.6em;
}

hr::before {
  content: '* * *';
  content: '* * *' / '';
}
/* prose:end */

footer {
  margin-block: 3.5rem 2rem;
  padding-block-start: 1.25rem;
  border-block-start: 1px solid var(--rule);
}

footer p {
  margin: 0;
}

/* The share row wraps when the labels get long (Portuguese does). */
.s {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  margin-block-end: 1rem;
}

/* The fine print links get a full 44px touch target. */
footer p:last-child a {
  display: inline-block;
  min-inline-size: 2.75rem;
  margin-inline-end: 1rem;
  padding-block: 0.75rem;
}

@media print {
  header,
  footer {
    display: none;
  }
}
`;

/** A tiny CSS minifier for the trusted stylesheets in this repository. */
export function minifyCss(css: string): string {
  return css
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\s+/g, ' ')
    .replace(/\s*([{}:;,>])\s*/g, '$1')
    .replace(/([\s:,(-])0\.(\d)/g, '$1.$2')
    .replace(/;}/g, '}')
    .trim();
}

export const POST_CSS = minifyCss(SOURCE);

const PROSE_SOURCE = SOURCE.split('/* prose:start */')[1]?.split('/* prose:end */')[0] ?? '';

/**
 * The prose rules of the post page, scoped under `scope`, for the compose
 * preview. Every selector in the block is prefixed; `article` (the post
 * body) becomes the scope itself.
 */
export function scopedProseCss(scope: string): string {
  return minifyCss(PROSE_SOURCE).replace(
    /([^{}]+)\{([^{}]*)\}/g,
    (_, selectors: string, body: string) =>
      `${selectors
        .split(',')
        .map((selector) =>
          selector.startsWith('article')
            ? selector.replace('article', scope)
            : `${scope} ${selector}`,
        )
        .join(',')}{${body}}`,
  );
}

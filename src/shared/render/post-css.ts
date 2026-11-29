// Styles for post pages and the 404 page. They are inlined into every page,
// so keep them small (the whole page budget is 10 kB). No web fonts: the
// system font stack is used. Colors and sizes are custom properties so a new
// design can be swapped in by changing the :root block.

const SOURCE = `
:root {
  --lt-bg: #fdfcfa;
  --lt-text: #1d1d1f;
  --lt-muted: #5f6368;
  --lt-link: #1a56db;
  --lt-rule: #e3e1dc;
  --lt-code-bg: #f1efea;
  --lt-note-bg: #fff6d6;
  --lt-danger: #b42318;
  --lt-measure: 40rem;
  --lt-font: system-ui, -apple-system, "Segoe UI", Roboto, "Noto Sans", Ubuntu, sans-serif;
  --lt-mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  color-scheme: light dark;
}
@media (prefers-color-scheme: dark) {
  :root {
    --lt-bg: #16171a;
    --lt-text: #e8e6e3;
    --lt-muted: #a3a3a3;
    --lt-link: #8ab4f8;
    --lt-rule: #33353a;
    --lt-code-bg: #24262b;
    --lt-note-bg: #3a3320;
    --lt-danger: #ff8a80;
  }
}
* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; }
body {
  margin: 0;
  background: var(--lt-bg);
  color: var(--lt-text);
  font: 1.125rem/1.65 var(--lt-font);
  overflow-wrap: break-word;
}
main, footer { max-width: var(--lt-measure); margin: 0 auto; padding: 0 1.25rem; }
main { padding-top: 2.5rem; }
h1 { font-size: 2rem; line-height: 1.2; margin: 0 0 .5rem; }
h2, h3, h4 { line-height: 1.3; margin: 2rem 0 .5rem; }
a { color: var(--lt-link); }
.meta { color: var(--lt-muted); font-size: .95rem; margin: 0 0 2rem; }
img { max-width: 100%; }
blockquote { margin: 1.5rem 0; padding-left: 1rem; border-left: 3px solid var(--lt-rule); color: var(--lt-muted); }
code { font-family: var(--lt-mono); font-size: .9em; background: var(--lt-code-bg); padding: .1em .3em; border-radius: 4px; }
pre { background: var(--lt-code-bg); padding: 1rem; overflow-x: auto; border-radius: 6px; line-height: 1.45; }
pre code { padding: 0; background: none; }
hr { border: 0; border-top: 1px solid var(--lt-rule); margin: 2rem 0; }
table { border-collapse: collapse; display: block; overflow-x: auto; }
th, td { border: 1px solid var(--lt-rule); padding: .4rem .6rem; }
.author { background: var(--lt-note-bg); border-radius: 8px; padding: .75rem 1rem; margin: 2.5rem 0 0; font-size: .95rem; }
.author p { margin: 0 0 .5rem; }
.author a { margin-right: 1rem; }
.author .danger { color: var(--lt-danger); }
footer { border-top: 1px solid var(--lt-rule); margin-top: 3rem; padding-top: 1rem; padding-bottom: 2rem; color: var(--lt-muted); font-size: .9rem; }
[hidden] { display: none !important; }
`;

/** A tiny CSS minifier for the trusted stylesheet above. */
export function minifyCss(css: string): string {
  return css
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\s+/g, ' ')
    .replace(/\s*([{}:;,>])\s*/g, '$1')
    .replace(/;}/g, '}')
    .trim();
}

export const POST_CSS = minifyCss(SOURCE);

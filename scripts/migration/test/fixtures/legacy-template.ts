/**
 * Builds post pages in the legacy format, the way lambdas/create-post.tsx and
 * components/post.tsx did (with the author-controls markup seen on the live
 * site in 2020). Used only to make synthetic fixtures: no real user's post is
 * ever copied into this repo, except Rico's own public sample.
 */
import { gzipSync } from 'node:zlib';
import MarkdownIt from 'markdown-it';
import sanitizeHtml from 'sanitize-html';

const md = new MarkdownIt('default', { linkify: true });

/** What preact-render-to-string escapes in text and attribute values. */
function esc(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export interface LegacyPostInput {
  id: string;
  user: string;
  handle: string;
  title: string;
  text: string;
  createdDate: string;
  /** Override data-post-id, to imitate a copied page. */
  embeddedId?: string;
  /** Leave out pieces, to build malformed pages. */
  omit?: { authorControls?: boolean; metadata?: boolean; article?: boolean; byline?: boolean };
}

export function legacyPostHtml(input: LegacyPostInput): string {
  const { id, user, handle, title: _title, text, createdDate, omit = {} } = input;
  const postId = input.embeddedId ?? id;
  const description = sanitizeHtml(text).replace(/"/g, '').slice(0, 200);
  const title = sanitizeHtml(_title).replace(/"/g, '') || `longtweet by @${handle}`;
  const metadata = omit.metadata
    ? ''
    : `<![CDATA[${JSON.stringify({
        summary: Buffer.from(sanitizeHtml(_title || text.substring(0, 100))).toString('base64'),
        createdDate,
      })}]]>`;

  const controls = omit.authorControls
    ? ''
    : `<div id="author-controls" data-user="${esc(user)}" data-post-id="${esc(postId)}" style="display: none;" class="author-controls caption"><div class="author-controls__description"><span role="img" aria-label="wave">👋</span> This is your post.</div><a href="https://twitter.com/intent/tweet?text=${encodeURIComponent(`https://longtweet.io/${postId}`)}" target="_blank" rel="noreferrer" class="author-controls__tweet-it button">Tweet</a><button id="delete" class="author-controls__delete-it button">Delete</button></div>`;
  const h1 = _title ? `<h1 class="title">${esc(_title)}</h1>` : '';
  const byline = omit.byline
    ? ''
    : `<p class="caption"><span>\u2014 by <a href="https://twitter.com/${encodeURIComponent(handle)}" target="_blank" rel="noreferrer">@${esc(handle)}</a>,</span> <span data-created-data="${esc(createdDate)}" id="created-date">${esc(createdDate)}</span></p>`;
  const article = omit.article ? '' : `<article>${md.render(text, {})}</article>`;

  return `<!DOCTYPE html>
    <html lang="en">
    ${metadata}
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <style>body{font-size:18px}</style>
      <title>${title}</title>
      <meta
        name="description"
        content="${description}"
      />
      <meta property="og:title" content="${title}">
      <meta property="og:site_name" content="longtweet.io">
      <meta property="og:url" content="https://longtweet.io/${postId}">
      <meta property="og:description" content="${description}">
      <meta name="copyright" content="Copyright © 2020 ${sanitizeHtml(handle)}" />
      <meta name="author" content="${sanitizeHtml(handle)}" />
      <link rel="manifest" href="/site.webmanifest">
    </head>
    <body><header class="header container"><div class="header-info"><a href="/" class="brand">longtweet.io </a><span class="caption">\u2014 simple ad-free posts</span></div><div class="spacer"></div><a href="/compose" class="compose-button caption new-post-button">New post</a></header><main class="container">${controls}${h1}${byline}${article}</main><footer class="footer container"><ul class="horizontal-list caption"><li><a href="/about">About</a></li><li><a href="/terms">Terms</a></li><li><a href="/privacy">Privacy</a></li></ul><p class="caption footer-paragraph">longtweet is a fast and reliable <a href="https://github.com/ricokahler/longtweet.io">open-source</a> blogging service created by <a href="https://twitter.com/ricokahler">@ricokahler</a> \u2014 offered ad-free</p></footer>
    <script>!function(){}();
</script>
    </body>
  </html>`;
}

/** gzip with a fixed header (mtime 0, OS unix) so fixtures regenerate byte for byte. */
export function gzipStable(data: string | Uint8Array): Buffer {
  const out = gzipSync(typeof data === 'string' ? Buffer.from(data, 'utf8') : data, { level: 9 });
  out[9] = 3;
  return out;
}

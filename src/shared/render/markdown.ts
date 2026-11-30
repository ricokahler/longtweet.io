import MarkdownIt from 'markdown-it';
import { escapeHtml, escapeText } from './text';

// The one Markdown renderer, used by the server at publish time and by the
// compose preview in the browser, so the preview matches the real page.
//
// Safety comes from markdown-it itself: raw HTML is off (html: false), so
// any tag in the source is shown as text, and every link and image URL goes
// through validateLink. We keep markdown-it's default validation (which
// rejects javascript:, vbscript: and file: URLs) and also reject every data:
// URL. Links get rel="noopener nofollow ugc". Images from this site (paths
// starting with "/") are shown inline; images from other sites are shown as
// links labelled with their alt text, so a post page never makes a request
// to another site (the page CSP only allows same-site images).
//
// The post title is the page's only first-level heading, so a "# Heading"
// in the body is rendered as a second-level heading. Deeper levels stay as
// written.

/** True for a same-site path such as /load-test-result.png (not //host/...). */
export function isSameSitePath(src: string): boolean {
  return src.startsWith('/') && !src.startsWith('//') && !src.startsWith('/\\');
}

export const LINK_REL = 'noopener nofollow ugc';

const md = new MarkdownIt('default', {
  html: false,
  linkify: true,
  typographer: false,
  breaks: false,
  // Fenced code: its text, escaped for element content. (markdown-it wraps
  // it in <pre><code>; the language goes in an attribute, fully escaped.)
  highlight: (code) => escapeText(code),
});

const defaultValidateLink = md.validateLink.bind(md);
md.validateLink = (url: string): boolean => defaultValidateLink(url) && !/^\s*data:/i.test(url);

md.core.ruler.push('demote_h1', (state) => {
  for (const token of state.tokens) {
    if ((token.type === 'heading_open' || token.type === 'heading_close') && token.tag === 'h1') {
      token.tag = 'h2';
    }
  }
});

// Text, inline code and indented code are element content: only & < and >
// need escaping there, so a quote costs one byte, not six. Every attribute
// (href, title, alt, the code language) keeps full escaping.
md.renderer.rules.text = (tokens, idx) => escapeText(tokens[idx]?.content ?? '');
md.renderer.rules.code_inline = (tokens, idx, _options, _env, self) => {
  const token = tokens[idx];
  return token ? `<code${self.renderAttrs(token)}>${escapeText(token.content)}</code>` : '';
};
md.renderer.rules.code_block = (tokens, idx, _options, _env, self) => {
  const token = tokens[idx];
  return token
    ? `<pre${self.renderAttrs(token)}><code>${escapeText(token.content)}</code></pre>\n`
    : '';
};

md.renderer.rules.link_open = (tokens, idx, options, _env, self) => {
  const token = tokens[idx];
  token?.attrSet('rel', LINK_REL);
  return self.renderToken(tokens, idx, options);
};

md.renderer.rules.image = (tokens, idx) => {
  const token = tokens[idx];
  if (!token) return '';
  const src = String(token.attrGet('src') ?? '');
  const alt = token.children?.map((child) => child.content).join('') || token.content || src;
  const label = escapeHtml(alt);
  if (!src) return label;
  if (isSameSitePath(src)) {
    return `<img src="${escapeHtml(src)}" alt="${label}" loading="lazy" decoding="async">`;
  }
  return `<a class="img" href="${escapeHtml(src)}" rel="${LINK_REL}">${label}</a>`;
};

/** Renders untrusted Markdown into safe HTML. */
export function renderMarkdown(source: string): string {
  return md.render(source);
}

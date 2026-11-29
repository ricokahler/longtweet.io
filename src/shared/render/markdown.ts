import MarkdownIt from 'markdown-it';
import { escapeHtml } from './text';

// The one Markdown renderer, used by the server at publish time and by the
// compose preview in the browser, so the preview matches the real page.
//
// Safety comes from markdown-it itself: raw HTML is off (html: false), so
// any tag in the source is shown as text, and every link and image URL goes
// through validateLink. We keep markdown-it's default validation (which
// rejects javascript:, vbscript: and file: URLs) and also reject every data:
// URL. Links get rel="noopener nofollow ugc". Images are shown as links so a
// post page never makes a request to another site.

export const LINK_REL = 'noopener nofollow ugc';

const md = new MarkdownIt('default', {
  html: false,
  linkify: true,
  typographer: false,
  breaks: false,
});

const defaultValidateLink = md.validateLink.bind(md);
md.validateLink = (url: string): boolean => defaultValidateLink(url) && !/^\s*data:/i.test(url);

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
  return `<a class="img" href="${escapeHtml(src)}" rel="${LINK_REL}">${label}</a>`;
};

/** Renders untrusted Markdown into safe HTML. */
export function renderMarkdown(source: string): string {
  return md.render(source);
}

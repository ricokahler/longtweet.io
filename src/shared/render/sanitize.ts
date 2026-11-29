import sanitizeHtml from 'sanitize-html';
import { isSameSitePath, LINK_REL } from './markdown';

// Defense in depth for stored HTML (posts migrated from 2020, whose Markdown
// was never kept). The migration sanitizes too; the renderer does it again
// with a strict allowlist, so nothing but plain article markup can reach a
// post page, whatever is stored. Server-side only (not bundled in the app).
//
// Allowed: the elements markdown-it produces, links (http, https, mailto),
// and same-site images. Everything else is removed: scripts, styles, frames,
// forms, meta and base tags, SVG and MathML, event handlers, style and class
// attributes. Images from other sites become links, as in renderMarkdown.

const ALLOWED_TAGS = [
  'p',
  'br',
  'hr',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'strong',
  'b',
  'em',
  'i',
  'u',
  's',
  'del',
  'ins',
  'mark',
  'small',
  'sub',
  'sup',
  'blockquote',
  'pre',
  'code',
  'kbd',
  'ul',
  'ol',
  'li',
  'dl',
  'dt',
  'dd',
  'a',
  'img',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'th',
  'td',
  'caption',
  'figure',
  'figcaption',
];

const OPTIONS: sanitizeHtml.IOptions = {
  allowedTags: ALLOWED_TAGS,
  allowedAttributes: {
    a: ['href', 'title'],
    img: ['src', 'alt', 'title'],
    ol: ['start'],
    th: ['align', 'colspan', 'rowspan'],
    td: ['align', 'colspan', 'rowspan'],
  },
  allowedSchemes: ['http', 'https', 'mailto'],
  allowedSchemesByTag: { img: [] },
  allowedSchemesAppliedToAttributes: ['href', 'src'],
  allowProtocolRelative: false,
  disallowedTagsMode: 'discard',
  // Text inside removed script, style and similar elements is dropped too.
  nonTextTags: ['script', 'style', 'textarea', 'option', 'noscript', 'title', 'template', 'iframe'],
  transformTags: {
    // The post title is the page's only first-level heading, as with Markdown.
    h1: 'h2',
    a: (tagName, attribs) => ({ tagName, attribs: { ...attribs, rel: LINK_REL } }),
    img: (tagName, attribs): sanitizeHtml.Tag => {
      const src = attribs.src ?? '';
      if (isSameSitePath(src)) {
        const image: sanitizeHtml.Attributes = { ...attribs, loading: 'lazy', decoding: 'async' };
        return { tagName, attribs: image };
      }
      const link: sanitizeHtml.Attributes = { href: src, rel: LINK_REL, class: 'img' };
      return { tagName: 'a', attribs: link, text: attribs.alt || src };
    },
  },
  allowedClasses: { a: ['img'] },
};

/** Cleans stored HTML down to plain article markup. */
export function sanitizeBodyHtml(html: string): string {
  return sanitizeHtml(html, {
    ...OPTIONS,
    allowedAttributes: {
      ...OPTIONS.allowedAttributes,
      a: ['href', 'title', 'rel', 'class'],
      img: ['src', 'alt', 'title', 'loading', 'decoding'],
    },
  });
}

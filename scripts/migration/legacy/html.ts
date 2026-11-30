/**
 * Small helpers over the parse5 tree. All body handling goes through a real
 * HTML parser; nothing here matches markup with regular expressions.
 */
import { parse, parseFragment, serialize } from 'parse5';
import type { DefaultTreeAdapterMap } from 'parse5';

export type Node = DefaultTreeAdapterMap['node'];
export type Element = DefaultTreeAdapterMap['element'];
export type ParentNode = DefaultTreeAdapterMap['parentNode'];
export type Document = DefaultTreeAdapterMap['document'];
export type DocumentFragment = DefaultTreeAdapterMap['documentFragment'];

export { parse as parseDocument, parseFragment, serialize };

export function isElement(node: Node): node is Element {
  return 'tagName' in node;
}

export function childrenOf(node: Node): Node[] {
  return 'childNodes' in node ? (node.childNodes) : [];
}

export function attr(el: Element, name: string): string | undefined {
  return el.attrs.find((a) => a.name === name)?.value;
}

export function hasClass(el: Element, name: string): boolean {
  return (attr(el, 'class') ?? '').split(/\s+/).includes(name);
}

/** Depth-first walk in document order. Return false from `visit` to skip a subtree. */
export function walk(node: Node, visit: (node: Node) => boolean | undefined): void {
  if (visit(node) === false) return;
  for (const child of childrenOf(node)) walk(child, visit);
  if (isElement(node) && node.tagName === 'template') {
    const content = (node as unknown as { content?: Node }).content;
    if (content) walk(content, visit);
  }
}

export function findAll(root: Node, pred: (el: Element) => boolean): Element[] {
  const out: Element[] = [];
  walk(root, (n) => {
    if (isElement(n) && pred(n)) out.push(n);
  });
  return out;
}

export function findFirst(root: Node, pred: (el: Element) => boolean): Element | undefined {
  let found: Element | undefined;
  walk(root, (n) => {
    if (found) return false;
    if (isElement(n) && pred(n)) {
      found = n;
      return false;
    }
  });
  return found;
}

export function byTag(tag: string) {
  return (el: Element) => el.tagName === tag;
}

/** Concatenated text of all descendant text nodes (like textContent). */
export function textContent(node: Node): string {
  let out = '';
  walk(node, (n) => {
    if (n.nodeName === '#text') out += (n as DefaultTreeAdapterMap['textNode']).value;
  });
  return out;
}

/** Serializes only the children of an element (like innerHTML). */
export function innerHtml(el: Element): string {
  return serialize(el as unknown as ParentNode);
}

const BLOCK_TAGS = new Set([
  'address', 'article', 'aside', 'blockquote', 'br', 'dd', 'details', 'div', 'dl', 'dt',
  'figcaption', 'figure', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr',
  'li', 'main', 'nav', 'ol', 'p', 'pre', 'section', 'summary', 'table', 'tbody', 'td',
  'tfoot', 'th', 'thead', 'tr', 'ul',
]);

const HIDDEN_TAGS = new Set(['script', 'style', 'template', 'noscript', 'head', 'title']);

/**
 * Visible text of a subtree with all runs of whitespace collapsed to one
 * space. Block boundaries count as whitespace, so `<p>a</p><p>b</p>` reads
 * "a b" whether or not the HTML has a newline between the paragraphs.
 */
export function visibleText(node: Node): string {
  const parts: string[] = [];
  const visit = (n: Node) => {
    if (n.nodeName === '#text') {
      parts.push((n as DefaultTreeAdapterMap['textNode']).value);
      return;
    }
    const block = isElement(n) && BLOCK_TAGS.has(n.tagName);
    if (isElement(n) && HIDDEN_TAGS.has(n.tagName)) return;
    if (block) parts.push(' ');
    for (const child of childrenOf(n)) visit(child);
    if (block) parts.push(' ');
  };
  visit(node);
  return normalizeWhitespace(parts.join(''));
}

export function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function visibleTextOfHtml(html: string): string {
  return visibleText(parseFragment(html));
}

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { POST_CSS } from './post-css';

// The design tokens live in three places: design/tokens.css (the design),
// src/web/styles/tokens.css (the app) and the post page stylesheet, which
// carries its own small copy so a post stays one request. Keep them equal.

const read = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');

/** The custom properties of the light :root block and of the dark-scheme block. */
function tokens(css: string): { light: Map<string, string>; dark: Map<string, string> } {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const darkStart = clean.search(/@media \(prefers-color-scheme: ?dark\)/);
  const parse = (block: string) =>
    new Map(
      [...block.matchAll(/(--[\w-]+)\s*:\s*([^;}]+)/g)].map(
        (m) => [m[1] ?? '', (m[2] ?? '').replace(/\s+/g, ' ').trim()] as const,
      ),
    );
  const lightBlock = clean.slice(0, darkStart);
  const darkBlock = clean.slice(
    darkStart,
    clean.indexOf('}', clean.indexOf('{', darkStart) + 1) + 1,
  );
  return { light: parse(lightBlock), dark: parse(darkBlock) };
}

describe('design tokens', () => {
  const design = tokens(read('design/tokens.css'));
  const app = tokens(read('src/web/styles/tokens.css'));
  const post = tokens(POST_CSS);

  it('the app uses exactly the design tokens, light and dark', () => {
    expect(Object.fromEntries(app.light)).toEqual(Object.fromEntries(design.light));
    expect(Object.fromEntries(app.dark)).toEqual(Object.fromEntries(design.dark));
  });

  it('the post page carries the same colors under the same names', () => {
    for (const [name, value] of post.light) {
      if (name.startsWith('--font')) continue; // shorter stacks on purpose, to save bytes
      expect(value, name).toBe(design.light.get(name));
    }
    for (const [name, value] of post.dark) expect(value, name).toBe(design.dark.get(name));
    expect(post.light.size).toBeGreaterThanOrEqual(7);
    expect(post.dark.size).toBe(7);
  });
});

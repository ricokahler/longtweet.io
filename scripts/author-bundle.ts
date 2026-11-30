import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { CATALOGS, LOCALES } from '../src/shared/i18n';
import { AUTHOR_KEYS } from '../src/web/author/keys';

// Builds /author.js, the author controls of a post page: one self-contained
// file with its styles and its few strings in all four languages. Post pages
// load it from a fixed path, so it is not content-hashed like the app's
// assets (it is deployed with the shell, revalidated on every load).
// Used by scripts/postbuild.ts and by the dev server.

const authorDir = fileURLToPath(new URL('../src/web/author/', import.meta.url));

export async function buildAuthorBundle(): Promise<string> {
  const css = await build({
    entryPoints: [`${authorDir}author.css`],
    bundle: true,
    minify: true,
    write: false,
    logLevel: 'silent',
  });
  const strings = Object.fromEntries(
    LOCALES.map((locale) => [
      locale,
      Object.fromEntries(AUTHOR_KEYS.map((key) => [key, CATALOGS[locale][key]])),
    ]),
  );
  const js = await build({
    entryPoints: [`${authorDir}author.ts`],
    bundle: true,
    minify: true,
    format: 'esm',
    target: 'es2022',
    write: false,
    legalComments: 'none',
    logLevel: 'silent',
    define: {
      __AUTHOR_CSS__: JSON.stringify(css.outputFiles[0]?.text.trim() ?? ''),
      __AUTHOR_STRINGS__: JSON.stringify(strings),
    },
  });
  const output = js.outputFiles[0]?.text;
  if (!output) throw new Error('author bundle: esbuild produced no output');
  return output;
}

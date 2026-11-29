import { fileURLToPath } from 'node:url';
import preact from '@preact/preset-vite';
import { defineConfig, type Plugin } from 'vite';
import { scopedProseCss } from './src/shared/render/post-css.ts';

// Builds the single-page app into dist/client. scripts/postbuild.ts then
// adds the CSP meta tag, the 404 page and /author.js. CDK uploads
// dist/client to the bucket's app/ prefix; the local server serves it with
// `npm start`.

/**
 * `import 'virtual:prose.css'` gives the app the post page's own prose rules,
 * scoped under .prose, so the compose preview is styled exactly like the
 * published post (design/DESIGN.md, "Notes for the builder").
 */
function proseCss(): Plugin {
  const id = 'virtual:prose.css';
  const resolved = `\0${id}`;
  return {
    name: 'longtweet-prose-css',
    resolveId: (source) => (source === id ? resolved : undefined),
    load: (loaded) => (loaded === resolved ? scopedProseCss('.prose') : undefined),
  };
}

export default defineConfig({
  root: fileURLToPath(new URL('./src/web', import.meta.url)),
  publicDir: 'public',
  plugins: [preact(), proseCss()],
  build: {
    outDir: fileURLToPath(new URL('./dist/client', import.meta.url)),
    emptyOutDir: true,
    target: 'es2022',
    assetsDir: 'assets',
    sourcemap: false,
  },
});

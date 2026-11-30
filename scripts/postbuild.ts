import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { APP_CSP } from '../src/shared/constants';
import { renderNotFoundPage } from '../src/shared/render/not-found-page';
import { buildAuthorBundle } from './author-bundle';

// Runs after `vite build`:
//  - S3 cannot send per-object headers, so the app's CSP goes in a meta tag
//    (only in the build; the dev server injects inline scripts for hot reload).
//  - Writes app/404.html, the page CloudFront serves when a post is missing.
//  - Writes app/author.js, the author controls that post pages load for
//    their author only.

const dist = fileURLToPath(new URL('../dist/client/', import.meta.url));
const indexPath = `${dist}index.html`;
const html = readFileSync(indexPath, 'utf8');
const marker = '<meta charset="utf-8" />';
if (!html.includes(marker)) throw new Error('index.html is missing the charset meta tag');
const index = html.includes('Content-Security-Policy')
  ? html
  : html.replace(
      marker,
      `${marker}\n    <meta http-equiv="Content-Security-Policy" content="${APP_CSP}" />`,
    );
writeFileSync(indexPath, index);
writeFileSync(
  `${dist}admin.html`,
  index.replace(marker, `${marker}\n    <meta name="robots" content="noindex, nofollow" />`),
);
const siteName = process.env.SITE_NAME?.trim() || 'Long Tweet';
writeFileSync(`${dist}404.html`, renderNotFoundPage(siteName));
const author = await buildAuthorBundle();
writeFileSync(`${dist}author.js`, author);

console.log(`postbuild: CSP meta tag, 404.html and author.js (${author.length} bytes) written`);

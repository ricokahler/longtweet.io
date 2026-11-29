import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { APP_CSP } from '../src/shared/constants';
import { renderHealthFixture } from '../src/shared/render/health-fixture';
import { renderNotFoundPage } from '../src/shared/render/not-found-page';

// Runs after `vite build`:
//  - S3 cannot send per-object headers, so the app's CSP goes in a meta tag
//    (only in the build; the dev server injects inline scripts for hot reload).
//  - Writes app/404.html, which CloudFront serves for unknown paths, and
//    app/healthchk.html, the fixture post page for uptime checks.

const dist = fileURLToPath(new URL('../dist/client/', import.meta.url));
const indexPath = `${dist}index.html`;
const html = readFileSync(indexPath, 'utf8');
const marker = '<meta charset="utf-8" />';
if (!html.includes(marker)) throw new Error('index.html is missing the charset meta tag');
if (!html.includes('Content-Security-Policy')) {
  writeFileSync(
    indexPath,
    html.replace(
      marker,
      `${marker}\n    <meta http-equiv="Content-Security-Policy" content="${APP_CSP}" />`,
    ),
  );
}
const siteName = process.env.SITE_NAME?.trim() || 'Long Tweet';
writeFileSync(`${dist}404.html`, renderNotFoundPage(siteName));
// Links on the fixture are relative, so the site URL only shows in og:url.
writeFileSync(`${dist}healthchk.html`, renderHealthFixture('https://longtweet.invalid', siteName));
console.log('postbuild: CSP meta tag, 404.html and healthchk.html written');

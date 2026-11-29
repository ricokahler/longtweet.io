// Screenshots every mockup at phone and desktop size, in light and dark.
//
//   npm i -D playwright-core        (in a scratch folder outside the repo)
//   NODE_PATH=/path/to/scratch/node_modules node design/tools/shoot.mjs
//
// Output:
//   design/screens/<mockup>.<phone|desktop>.<light|dark>.png        the viewport
//   design/screens/full/<mockup>.<phone|desktop>.<light|dark>.png   the whole page
//
// Phone is 390x844 at 2x pixel density (whole-page shots are 1x). Desktop is
// 1440x900 at 1x. If "sharp" is installed next to playwright-core, each PNG
// is re-encoded with a 256 color palette to keep the repository small.
// Pass mockup names to limit the run: node shoot.mjs home post

import { createRequire } from 'node:module';
import { readdirSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(join(process.env.NODE_PATH || process.cwd(), 'noop.js'));
const { chromium } = require('playwright-core');
let sharp = null;
try {
  sharp = require('sharp');
} catch {}

async function save(path, buffer) {
  const out = sharp
    ? await sharp(buffer).png({ palette: true, colors: 256, quality: 100, effort: 10, compressionLevel: 9 }).toBuffer()
    : buffer;
  writeFileSync(path, out.length < buffer.length ? out : buffer);
}

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const mockups = join(root, 'mockups');
const screens = join(root, 'screens');
mkdirSync(join(screens, 'full'), { recursive: true });

const only = process.argv.slice(2);
const names = readdirSync(mockups)
  .filter((f) => f.endsWith('.html'))
  .map((f) => f.replace(/\.html$/, ''))
  .filter((n) => only.length === 0 || only.includes(n));

const sizes = {
  phone: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  desktop: { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 },
};

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || '/usr/bin/chromium' });
for (const [size, options] of Object.entries(sizes)) {
  for (const colorScheme of ['light', 'dark']) {
    const context = await browser.newContext({ ...options, colorScheme, reducedMotion: 'reduce' });
    const page = await context.newPage();
    for (const name of names) {
      await page.goto(pathToFileURL(join(mockups, `${name}.html`)).href);
      await page.waitForLoadState('networkidle');
      const file = `${name}.${size}.${colorScheme}.png`;
      await save(join(screens, file), await page.screenshot());
      await save(join(screens, 'full', file), await page.screenshot({ fullPage: true, scale: 'css' }));
      console.log(file);
    }
    await context.close();
  }
}
await browser.close();

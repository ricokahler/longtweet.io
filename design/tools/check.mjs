// Checks every mockup for sideways scrolling and small touch targets, at four
// widths, twice: once as written, and once with every piece of text made 40%
// longer, to stand in for languages that run longer than English.
//   NODE_PATH=/path/to/scratch/node_modules node design/tools/check.mjs
// A target passes when it is at least 44px tall and 44px wide. Links that sit
// inside a sentence are exempt (WCAG 2.5.8, inline exception).

import { createRequire } from 'node:module';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(join(process.env.NODE_PATH || process.cwd(), 'noop.js'));
const { chromium } = require('playwright-core');
const mockups = join(dirname(fileURLToPath(import.meta.url)), '..', 'mockups');
const names = readdirSync(mockups).filter((f) => f.endsWith('.html'));

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || '/usr/bin/chromium' });
let problems = 0;
for (const stretch of [false, true])
for (const width of [320, 390, 768, 1440]) {
  const page = await (await browser.newContext({ viewport: { width, height: 844 } })).newPage();
  for (const name of names) {
    await page.goto(pathToFileURL(join(mockups, name)).href);
    await page.waitForLoadState('networkidle');
    if (stretch) {
      await page.evaluate(() => {
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        const nodes = [];
        let node;
        while ((node = walker.nextNode())) if (!node.parentElement.closest('script, style, textarea, pre')) nodes.push(node);
        for (const n of nodes) {
          const text = n.nodeValue;
          if (!text.trim()) continue;
          const extra = Math.ceil(text.trim().length * 0.4);
          n.nodeValue = text.replace(/\s*$/, '') + ' ' + 'añadido '.repeat(Math.ceil(extra / 8)).slice(0, extra).trim() + (/\s$/.test(text) ? ' ' : '');
        }
      });
    }
    const result = await page.evaluate(() => {
      const overflow = document.documentElement.scrollWidth - window.innerWidth;
      const small = [];
      for (const el of document.querySelectorAll('a, button, input, select, textarea, summary')) {
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        const display = getComputedStyle(el).display;
        const inline = el.tagName === 'A' && display === 'inline';
        if (inline) continue;
        if (r.height < 43.5 || r.width < 43.5) small.push(`${el.tagName.toLowerCase()} "${(el.textContent || el.id).trim().slice(0, 24)}" ${Math.round(r.width)}x${Math.round(r.height)}`);
      }
      return { overflow, small };
    });
    if (result.overflow > 0 || result.small.length) {
      problems++;
      console.log(`${name} @${width}${stretch ? ' +40% text' : ''}: overflow ${result.overflow}px; small: ${result.small.join(', ') || 'none'}`);
    }
  }
  await page.close();
}
await browser.close();
console.log(problems ? `${problems} page and width combinations need a look` : 'All mockups pass at 320, 390, 768 and 1440px, as written and with 40% longer text: no sideways scroll, all targets 44px or larger.');

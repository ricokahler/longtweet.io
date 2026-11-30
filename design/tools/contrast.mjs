// Prints the WCAG contrast ratio of every color pairing the design uses,
// read straight from design/tokens.css. Run: node design/tools/contrast.mjs
// Exits with an error if any pairing misses its target.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'tokens.css'), 'utf8');
const [lightBlock, darkBlock] = [css.split('@media (prefers-color-scheme: dark)')[0], css.split('@media (prefers-color-scheme: dark)')[1].split('@media')[0]];
const parse = (block) => Object.fromEntries([...block.matchAll(/--([a-z0-9-]+):\s*(#[0-9a-f]{6})/gi)].map((m) => [m[1], m[2].toLowerCase()]));
const themes = { light: parse(lightBlock), dark: { ...parse(lightBlock), ...parse(darkBlock) } };

const luminance = (hex) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a, b) => {
  const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m);
  return (x + 0.05) / (y + 0.05);
};

// [foreground, background, minimum, what it is used for]
const pairs = [
  ['ink', 'paper', 4.5, 'Body text, titles'],
  ['ink', 'paper-raised', 4.5, 'Text in inputs, editor, dialogs'],
  ['ink', 'paper-tint', 4.5, 'Code, text in panels'],
  ['ink-2', 'paper', 4.5, 'Bylines, hints, footer text'],
  ['ink-2', 'paper-raised', 4.5, 'Secondary text on raised surfaces'],
  ['ink-2', 'paper-tint', 4.5, 'Status bar, panel text'],
  ['ink-3', 'paper', 4.5, 'Quietest text'],
  ['ink-3', 'paper-raised', 4.5, 'Placeholders'],
  ['ink-3', 'paper-tint', 4.5, 'Disabled button label'],
  ['on-ink', 'ink', 4.5, 'Primary button, toast'],
  ['on-ink', 'ink-hover', 4.5, 'Primary button, hover'],
  ['rubric', 'paper', 4.5, 'Link hover, error text, Delete label'],
  ['rubric', 'paper-raised', 4.5, 'Error text under an input'],
  ['rubric', 'paper-tint', 4.5, 'Delete label inside a panel, error status'],
  ['rubric-strong', 'rubric-tint', 4.5, 'Delete label, hover'],
  ['ink', 'rubric-tint', 4.5, 'Text in the error panel'],
  ['on-rubric', 'rubric', 4.5, 'Solid delete button'],
  ['on-rubric', 'rubric-strong', 4.5, 'Solid delete button, hover'],
  ['ink', 'selection', 4.5, 'Selected text'],
  ['line', 'paper', 3, 'Control borders (not text)'],
  ['line', 'paper-raised', 3, 'Input border against its own fill (not text)'],
  ['line', 'paper-tint', 3, 'Control borders inside a panel (not text)'],
  ['focus', 'paper', 3, 'Focus ring (not text)'],
  ['focus', 'paper-tint', 3, 'Focus ring inside a panel (not text)'],
  ['rubric', 'paper', 3, 'Link underline, quote rule, error border (not text)'],
];

let failed = false;
console.log('| Foreground | Background | Use | Light | Dark | Needs |');
console.log('| --- | --- | --- | --- | --- | --- |');
for (const [fg, bg, min, use] of pairs) {
  const values = ['light', 'dark'].map((theme) => {
    const r = ratio(themes[theme][fg], themes[theme][bg]);
    if (r < min) failed = true;
    return `${r.toFixed(2)}:1`;
  });
  console.log(`| \`--${fg}\` | \`--${bg}\` | ${use} | ${values[0]} | ${values[1]} | ${min}:1 |`);
}
if (failed) {
  console.error('\nAt least one pairing is below its target.');
  process.exit(1);
}

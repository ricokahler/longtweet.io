// House-style checks for text, outside legacy/:
//  - no em dash (U+2014) in any tracked file: use a colon, comma,
//    parentheses or a new sentence instead;
//  - user-facing copy says "X", never "Twitter": the translation catalogs,
//    the web app, the post renderer and the seeded sample posts. The
//    `twitter:` Open Graph meta tag names are allowed.
// The one exception to both is Rico's 2020 post, which the design mockups
// quote word for word (design/DESIGN.md, "Copy").
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const EM_DASH = String.fromCharCode(0x2014);
const COPY_FILES = [
  /^src\/shared\/i18n\/locales\//,
  /^src\/web\//,
  /^src\/shared\/render\//,
  /^scripts\/seed-posts\.ts$/,
];
const TWITTER = /twitter(?!:)/i;
const QUOTES_RICOS_POST = new Set([
  'design/mockups/my-posts.html',
  'design/mockups/post-author.html',
  'design/mockups/post.html',
  'design/tools/build.mjs',
  'design/tools/sample-post.html',
]);

const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard'], { encoding: 'utf8' })
  .split('\n')
  .filter((file) => file && !file.startsWith('legacy/') && !file.endsWith('package-lock.json'))
  .filter((file) => !QUOTES_RICOS_POST.has(file));

const problems = [];
for (const file of files) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    continue;
  }
  const isCopy = COPY_FILES.some((pattern) => pattern.test(file)) && !file.endsWith('.test.ts');
  text.split('\n').forEach((line, index) => {
    if (line.includes(EM_DASH)) problems.push(`${file}:${index + 1}: em dash`);
    if (isCopy && TWITTER.test(line) && !line.trimStart().startsWith('//')) {
      problems.push(`${file}:${index + 1}: say "X", not "Twitter"`);
    }
  });
}

if (problems.length > 0) {
  console.error(`House-style problems:\n${problems.join('\n')}`);
  process.exit(1);
}
console.log(`check-text: ${files.length} files, no em dashes, no "Twitter" in copy`);

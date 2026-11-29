// Fails when a tracked file outside legacy/ contains an em dash (U+2014).
// House style: use a colon, comma, parentheses or a new sentence instead.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const EM_DASH = String.fromCharCode(0x2014);
const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard'], { encoding: 'utf8' })
  .split('\n')
  .filter((file) => file && !file.startsWith('legacy/') && !file.endsWith('package-lock.json'));

const problems = [];
for (const file of files) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    continue;
  }
  text.split('\n').forEach((line, index) => {
    if (line.includes(EM_DASH)) problems.push(`${file}:${index + 1}`);
  });
}

if (problems.length > 0) {
  console.error(`Em dashes found (not allowed outside legacy/):\n${problems.join('\n')}`);
  process.exit(1);
}
console.log(`check-text: ${files.length} files, no em dashes`);

import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

// The runbook's check that no deletion job is open (deletion-sweep-stuck,
// step 5) decides when an incident is closed, so it is run here exactly as
// written, against a stub `aws` that returns a fixed query result.

const runbook = readFileSync(
  path.join(import.meta.dirname, '..', '..', 'docs', 'runbook.md'),
  'utf8',
);

/** The shell block in the runbook that prints "Open deletion jobs". */
function openJobsSnippet(): string {
  const blocks = [...runbook.matchAll(/^( *)```sh\n([\s\S]*?)^\1```$/gm)];
  const found = blocks.find((block) => block[2]?.includes('Open deletion jobs'));
  if (!found) throw new Error('No open deletion jobs snippet in docs/runbook.md');
  const indent = found[1] ?? '';
  return (found[2] ?? '')
    .split('\n')
    .map((line) => (line.startsWith(indent) ? line.slice(indent.length) : line))
    .join('\n');
}

const work = mkdtempSync(path.join(tmpdir(), 'longtweet-runbook-'));
afterAll(() => rmSync(work, { recursive: true, force: true }));
const stub = path.join(work, 'bin');
mkdirSync(stub);
writeFileSync(
  path.join(stub, 'aws'),
  '#!/bin/bash\n[ -n "${STUB_STDERR:-}" ] && echo "$STUB_STDERR" >&2\n[ -f "${STUB_OUTPUT:-}" ] && cat "$STUB_OUTPUT"\nexit "${STUB_STATUS:-0}"\n',
);
chmodSync(path.join(stub, 'aws'), 0o755);

let cases = 0;
function run(output: unknown, status = 0, stderr = '') {
  cases += 1;
  const file = path.join(work, `output-${cases}.json`);
  writeFileSync(file, typeof output === 'string' ? output : JSON.stringify(output));
  const result = spawnSync('bash', ['-c', openJobsSnippet()], {
    encoding: 'utf8',
    env: {
      PATH: `${stub}:${process.env.PATH ?? ''}`,
      TABLE: 'LongTweet-test-table',
      STUB_OUTPUT: file,
      STUB_STATUS: String(status),
      STUB_STDERR: stderr,
    },
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}
interface Case {
  output: unknown;
  status?: number;
  stderr?: string;
}
/** A query result whose items hold these deletion records, as the app stores them. */
const items = (...records: Record<string, unknown>[]) => ({
  Items: records.map((record) => ({ v: { S: JSON.stringify(record) } })),
  Count: records.length,
});

describe('runbook: open deletion jobs check', () => {
  it('counts the open jobs and lists their start times, oldest first, never the account', () => {
    const result = run(
      items(
        { handle: 'someone', userId: 'u1', startedAt: '2026-11-29T22:00:00.000Z' },
        { handle: 'another', userId: 'u2', startedAt: '2026-11-29T20:00:00.000Z' },
      ),
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(
      'Open deletion jobs: 2\n2026-11-29T20:00:00.000Z\n2026-11-29T22:00:00.000Z\n',
    );
    expect(result.stdout).not.toMatch(/someone|another|u1|u2/);
  });

  it('accepts February 29 in a leap year and fractional seconds', () => {
    const result = run(
      items({ startedAt: '2028-02-29T12:00:00Z' }, { startedAt: '2026-11-29T22:00:00.123Z' }),
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(
      'Open deletion jobs: 2\n2026-11-29T22:00:00.123Z\n2028-02-29T12:00:00Z\n',
    );
  });

  it('reports zero open jobs', () => {
    const result = run(items());
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('Open deletion jobs: 0\n');
  });

  it.each<[string, Case]>([
    ['the query fails', { output: '', status: 254, stderr: 'AccessDeniedException' }],
    ['the output is not a list of items', { output: { oops: 1 } }],
    ['the output is not JSON', { output: 'not json' }],
    ['a job has no start time', { output: items({ startedAt: '2026-11-29T20:00:00.000Z' }, {}) }],
    ['a start time is null', { output: items({ startedAt: null }) }],
    ['a start time is not a timestamp', { output: items({ startedAt: 'yesterday' }) }],
    ['a start time is not a real date', { output: items({ startedAt: '2026-13-45T99:00:00Z' }) }],
    // jq would read these as December 1 and March 1.
    ['a start time is November 31', { output: items({ startedAt: '2026-11-31T12:00:00.000Z' }) }],
    [
      'a start time is February 29 in a non-leap year',
      { output: items({ startedAt: '2026-02-29T12:00:00Z' }) },
    ],
    ['a stored value is not JSON', { output: { Items: [{ v: { S: 'nope' } }], Count: 1 } }],
    ['an item has no stored value', { output: { Items: [{}], Count: 1 } }],
  ])('keeps the incident open when %s', (_label, { output, status = 0, stderr = '' }) => {
    const result = run(output, status, stderr);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/the incident stays open/);
    expect(result.stdout).not.toMatch(/Open deletion jobs/);
  });
});

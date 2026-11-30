/**
 * npm run stats -- --snapshot <dir | s3://bucket/snapshots/<id>/> [--json <file>]
 *
 * Private usage numbers for Rico, read from a snapshot. Prints to the
 * terminal only. Never commit the output.
 */
import { writeFile } from 'node:fs/promises';
import { scanSnapshot } from '../legacy/scan';
import { computeStats, formatStats } from '../stats/stats';
import { args, fail, openSnapshot, runCli, userPath } from './shared';

const USAGE = `Usage: npm run stats -- --snapshot <folder | s3://bucket/snapshots/<id>/> [--json <file>]

  --snapshot <path>  Snapshot folder, or its S3 location
  --region <region>  Region when the snapshot is in S3
  --json <file>      Also write the numbers as JSON (keep it out of git)`;

async function main() {
  const a = args(
    { snapshot: { type: 'string' }, region: { type: 'string' }, json: { type: 'string' } },
    USAGE,
  );
  if (!a.snapshot) fail(`--snapshot is required\n\n${USAGE}`, 64);
  const scan = await scanSnapshot(openSnapshot(a.snapshot, a.region));
  const stats = computeStats(scan);
  console.log(formatStats(stats));
  if (a.json) {
    await writeFile(userPath(a.json), `${JSON.stringify(stats, null, 2)}\n`);
    console.log(`\nWrote ${userPath(a.json)}`);
  }
}

void runCli(async () => {
  await main();
  return 0;
}).then((code) => {
  process.exitCode = code;
});

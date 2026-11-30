/**
 * npm run migrate:snapshot -- --bucket longtweet.io --out <dir | s3://staging-bucket>
 *
 * Copies every object of the legacy bucket, exactly as stored, into a
 * snapshot. Read-only on the source: it sends ListObjectsV2 and GetObject and
 * nothing else. Resumable: run the same command again after an interruption.
 */
import path from 'node:path';
import { S3Client } from '@aws-sdk/client-s3';
import { S3ReadOnlyBucket, exportSnapshot } from '../snapshot/exporter';
import { assertPlainBucketName } from '../load/target';
import {
  LocalSnapshot,
  S3SnapshotWriter,
  parseLocation,
  type SnapshotWriter,
} from '../snapshot/store';
import { args, fail, int, runCli, userPath } from './shared';

const USAGE = `Usage: npm run migrate:snapshot -- --bucket <source bucket> --out <folder | s3://snapshot-bucket>

  --bucket <name>        Bucket to read (production: longtweet.io, or a staging copy of it)
  --prefix <prefix>      Read only keys under this prefix and strip it (for a staging copy)
  --region <region>      Region of the source bucket (default us-east-1)
  --out <dest>           Local folder (each snapshot goes in <out>/<takenAt>/), or
                         s3://bucket[/prefix] (each snapshot goes in snapshots/<takenAt>/)
  --out-region <region>  Region of the destination bucket (default: --region)
  --state <file>         Progress journal (default: <out>/.progress.jsonl, or
                         data/migration/<bucket>.progress.jsonl for S3)
  --concurrency <n>      Parallel downloads (default 8)
  --allow-etag-mismatch  Accept objects whose MD5 ETag does not match the bytes (not recommended)`;

async function main() {
  const a = args(
    {
      bucket: { type: 'string' },
      prefix: { type: 'string' },
      region: { type: 'string' },
      out: { type: 'string' },
      'out-region': { type: 'string' },
      state: { type: 'string' },
      concurrency: { type: 'string' },
      'allow-etag-mismatch': { type: 'boolean' },
    },
    USAGE,
  );
  if (!a.bucket || !a.out) fail(`--bucket and --out are required\n\n${USAGE}`, 64);
  const region = a.region ?? 'us-east-1';
  const source = new S3ReadOnlyBucket(new S3Client({ region }), a.bucket);

  const dest = parseLocation(a.out.startsWith('s3://') ? a.out : userPath(a.out));
  let destination: (id: string) => SnapshotWriter;
  let journalPath: string;
  if (dest.kind === 'local') {
    // Each snapshot gets its own folder under --out: <out>/<takenAt>/.
    journalPath = a.state ? userPath(a.state) : path.join(dest.dir, '.progress.jsonl');
    destination = (id) => new LocalSnapshot(path.join(dest.dir, id));
  } else {
    try {
      assertPlainBucketName(dest.bucket, '--out bucket');
    } catch (err) {
      fail((err as Error).message);
    }
    if (dest.bucket === a.bucket) fail('--out must be a different bucket from --bucket');
    journalPath = userPath(
      a.state ?? path.join('data', 'migration', `${dest.bucket}.progress.jsonl`),
    );
    const client = new S3Client({ region: a['out-region'] ?? region });
    const base = dest.prefix || 'snapshots/';
    destination = (id) => new S3SnapshotWriter(client, dest.bucket, `${base}${id}/`);
  }

  const result = await exportSnapshot({
    source,
    prefix: a.prefix ?? '',
    region,
    destination,
    journalPath,
    concurrency: int(a.concurrency, 8, 'concurrency'),
    allowEtagMismatch: a['allow-etag-mismatch'],
    log: (line) => console.log(line),
  });

  console.log('');
  console.log(
    `Listed ${result.listed}, downloaded ${result.downloaded}, already done ${result.resumed}, failed ${result.failures.length}`,
  );
  for (const f of result.failures) console.log(`  failed ${JSON.stringify(f.key)}: ${f.reason}`);
  if (!result.manifest) {
    fail(`unfinished snapshot at ${result.location}; run the same command again to resume`, 1);
  }
  console.log(`Snapshot: ${result.location}`);
}

void runCli(async () => {
  await main();
  return 0;
}).then((code) => {
  process.exitCode = code;
});

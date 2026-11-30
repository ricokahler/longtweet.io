// The stack the migration writes to. Only two kinds are accepted:
//
//   folder:<dir>       a local copy of the new stack (the dev server's data folder),
//                      locked by the migration while it writes
//   stage:<stage>      the new stack's table and bucket, by exact name, read
//                      from the CloudFormation outputs of LongTweet-<stage>
//   config:<file>      the same two names from an explicit JSON file
//
// Anything else is refused. Names must be plain DynamoDB table and S3 bucket
// names: ARNs, access point aliases and other indirect identifiers are
// rejected, and so is every name the legacy stack uses, so the old bucket
// and tables can never be written to or deleted from.

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import { stackName } from '../../../infra/config';
import { awsStore, openFolderStore, readOnly, type AwsClients, type MigrationStore } from './store';

/** Names the legacy stack uses. */
export const LEGACY_RESOURCES = [
  'longtweet.io',
  'longtweet-posts',
  'longtweet-users',
  'longtweet-login',
];

const TABLE_NAME = /^[A-Za-z0-9_.-]{3,255}$/;
const BUCKET_NAME = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
// Suffixes S3 reserves for access point aliases, Object Lambda, directory
// buckets, table buckets and multi-region access points.
const BUCKET_ALIAS_SUFFIXES = ['-s3alias', '--ol-s3', '--x-s3', '--table-s3', '.mrap'];
const BUCKET_RESERVED_PREFIXES = ['xn--', 'sthree-', 'amzn-s3-demo-'];

function isLegacy(name: string): boolean {
  return LEGACY_RESOURCES.includes(name.toLowerCase());
}

/** Throws unless `name` is a plain S3 bucket name that is not the legacy bucket. */
export function assertPlainBucketName(name: string, what = 'bucket'): void {
  const problem = !BUCKET_NAME.test(name)
    ? 'is not a plain S3 bucket name (ARNs and other identifiers are refused)'
    : name.includes('..') || /^\d+\.\d+\.\d+\.\d+$/.test(name)
      ? 'is not a valid S3 bucket name'
      : BUCKET_ALIAS_SUFFIXES.some((s) => name.endsWith(s))
        ? 'is an access point or other alias, not a bucket'
        : BUCKET_RESERVED_PREFIXES.some((p) => name.startsWith(p))
          ? 'uses a reserved S3 prefix'
          : isLegacy(name)
            ? 'belongs to the legacy stack, which the migration never changes'
            : null;
  if (problem) throw new Error(`refusing ${what} ${JSON.stringify(name)}: it ${problem}`);
}

/** Throws unless `name` is a plain DynamoDB table name that is not a legacy table. */
export function assertPlainTableName(name: string): void {
  const problem = !TABLE_NAME.test(name)
    ? 'is not a plain DynamoDB table name (ARNs and other identifiers are refused)'
    : isLegacy(name)
      ? 'belongs to the legacy stack, which the migration never changes'
      : null;
  if (problem) throw new Error(`refusing table ${JSON.stringify(name)}: it ${problem}`);
}

export type TargetSpec =
  | { kind: 'folder'; dir: string }
  | {
      kind: 'aws';
      /** Where the names came from. */
      from: 'stack-outputs' | 'config';
      stage?: string;
      table: string;
      bucket: string;
      region: string;
      ledger?: { cluster: string; secret: string };
    };

export interface OpenedTarget {
  spec: TargetSpec;
  store: MigrationStore;
  description: string;
}

export interface TargetDeps {
  cloudFormation?: (region: string) => CloudFormationClient;
  /** Injected in tests; real runs use the default AWS clients. */
  aws?: AwsClients;
}

async function stackOutputs(stage: string, region: string, deps: TargetDeps) {
  const client = deps.cloudFormation?.(region) ?? new CloudFormationClient({ region });
  const name = stackName(stage);
  const result = await client.send(new DescribeStacksCommand({ StackName: name }));
  const outputs = result.Stacks?.[0]?.Outputs ?? [];
  const get = (key: string) => outputs.find((o) => o.OutputKey === key)?.OutputValue;
  const table = get('TableName');
  const bucket = get('BucketName');
  if (!table || !bucket) throw new Error(`stack ${name} has no TableName and BucketName outputs`);
  const cluster = get('OwnerMigrationClusterArn');
  const secret = get('OwnerMigrationSecretArn');
  return { table, bucket, ...(cluster && secret ? { ledger: { cluster, secret } } : {}) };
}

/** Turns a --target argument into a checked target spec. */
export async function resolveTarget(
  arg: string,
  opts: { region?: string; resolvePath?: (p: string) => string } & TargetDeps = {},
): Promise<TargetSpec> {
  const resolvePath = opts.resolvePath ?? ((p: string) => path.resolve(p));
  const region = opts.region ?? 'us-east-1';
  if (arg.startsWith('folder:')) return { kind: 'folder', dir: resolvePath(arg.slice(7)) };
  if (arg.startsWith('stage:')) {
    const stage = arg.slice(6);
    if (!/^[a-z0-9-]{1,40}$/.test(stage)) throw new Error(`invalid stage ${JSON.stringify(stage)}`);
    const outputs = await stackOutputs(stage, region, opts);
    const spec: TargetSpec = { kind: 'aws', from: 'stack-outputs', stage, region, ...outputs };
    checkSpec(spec);
    return spec;
  }
  if (arg.startsWith('config:')) {
    const raw = JSON.parse(await readFile(resolvePath(arg.slice(7)), 'utf8')) as Record<
      string,
      unknown
    >;
    const { table, bucket } = raw;
    const ledger = raw.ledger as { cluster?: unknown; secret?: unknown } | undefined;
    if (typeof table !== 'string' || typeof bucket !== 'string') {
      throw new Error('target config needs "table" and "bucket" (the new stack\'s exact names)');
    }
    const spec: TargetSpec = {
      kind: 'aws',
      from: 'config',
      table,
      bucket,
      region: typeof raw.region === 'string' ? raw.region : region,
      ...(typeof raw.stage === 'string' ? { stage: raw.stage } : {}),
      ...(typeof ledger?.cluster === 'string' && typeof ledger.secret === 'string'
        ? { ledger: { cluster: ledger.cluster, secret: ledger.secret } }
        : {}),
    };
    checkSpec(spec);
    return spec;
  }
  throw new Error(`unknown --target ${arg}; use folder:<dir>, stage:<stage> or config:<file>`);
}

function checkSpec(spec: TargetSpec): void {
  if (spec.kind !== 'aws') return;
  assertPlainTableName(spec.table);
  assertPlainBucketName(spec.bucket);
  if (!/^[a-z]{2}(-[a-z]+)+-\d$/.test(spec.region)) {
    throw new Error(`invalid region ${JSON.stringify(spec.region)}`);
  }
}

export function describeTarget(spec: TargetSpec): string {
  return spec.kind === 'folder'
    ? `folder:${spec.dir}`
    : `aws:${spec.region}:dynamodb/${spec.table}+s3/${spec.bucket}`;
}

/**
 * Checks a spec again (for example one read back from a run manifest): the
 * names must still be plain, non-legacy names, and a spec that came from
 * stack outputs must still match them.
 */
export async function checkTarget(spec: TargetSpec, deps: TargetDeps = {}): Promise<void> {
  if (spec.kind === 'folder') return;
  checkSpec(spec);
  if (spec.from === 'stack-outputs') {
    if (!spec.stage) throw new Error('a stack-outputs target needs its stage');
    const now = await stackOutputs(spec.stage, spec.region, deps);
    if (
      spec.ledger &&
      (now.ledger?.cluster !== spec.ledger.cluster || now.ledger.secret !== spec.ledger.secret)
    ) {
      throw new Error(
        `stack ${stackName(spec.stage)} no longer points at the recorded migration ledger`,
      );
    }
    if (now.table !== spec.table || now.bucket !== spec.bucket) {
      throw new Error(
        `stack ${stackName(spec.stage)} now outputs ${now.table} and ${now.bucket}, not ${spec.table} and ${spec.bucket}`,
      );
    }
  }
}

/** Opens the store for a checked spec. A folder target is locked until `store.close()`. */
export async function openTarget(
  spec: TargetSpec,
  opts: TargetDeps & { owner?: string; readOnly?: boolean; log?: (line: string) => void } = {},
): Promise<OpenedTarget> {
  await checkTarget(spec, opts);
  const owner = opts.owner ?? 'migration';
  let store: MigrationStore;
  if (spec.kind === 'aws') {
    const aws = awsStore(spec.table, spec.bucket, spec.region, opts.aws);
    store = opts.readOnly ? readOnly(aws) : aws;
  } else {
    store = await openFolderStore(spec.dir, {
      owner,
      ...(opts.readOnly ? { readOnly: true } : {}),
      ...(opts.log ? { log: opts.log } : {}),
    });
  }
  return { spec, store, description: describeTarget(spec) };
}

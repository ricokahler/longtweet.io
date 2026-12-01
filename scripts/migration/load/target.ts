// Resolve AWS migration destinations and credentials from one stage stack.
// Folder targets are also available for local planning.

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
      from: 'stack-outputs';
      stage: string;
      table: string;
      tableArn: string;
      bucket: string;
      region: string;
      ledger: { cluster: string; secret: string };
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
  const tableArn = get('TableArn');
  const bucket = get('BucketName');
  const cluster = get('OwnerMigrationClusterArn');
  const secret = get('OwnerMigrationSecretArn');
  if (!table || !tableArn || !bucket || !cluster || !secret)
    throw new Error(`Stack ${name} must provide the table, bucket and migration ledger outputs`);
  const stackArn = result.Stacks?.[0]?.StackId;
  const match = stackArn?.match(/^arn:([^:]+):cloudformation:([^:]+):(\d+):stack\/([^/]+)\/[^/]+$/);
  if (!match || match[2] !== region || match[4] !== name)
    throw new Error(`Could not verify the identity of stack ${name}`);
  const [, partition, , account] = match;
  if (
    tableArn !== `arn:${partition}:dynamodb:${region}:${account}:table/${table}` ||
    !cluster.startsWith(`arn:${partition}:rds:${region}:${account}:cluster:`) ||
    !secret.startsWith(`arn:${partition}:secretsmanager:${region}:${account}:secret:`)
  )
    throw new Error(`Stack ${name} has migration outputs outside its account or region`);
  return { table, tableArn, bucket, ledger: { cluster, secret } };
}

/** Turns a --target argument into a checked target spec. */
export async function resolveTarget(
  arg: string,
  opts: { region?: string; resolvePath?: (p: string) => string } & TargetDeps = {},
): Promise<TargetSpec> {
  const resolvePath = opts.resolvePath ?? ((p: string) => path.resolve(p));
  let region = opts.region ?? 'us-east-1';
  if (arg.startsWith('folder:')) return { kind: 'folder', dir: resolvePath(arg.slice(7)) };
  let stage: string;
  if (arg.startsWith('stage:')) {
    stage = arg.slice(6);
  } else if (arg.startsWith('config:')) {
    const raw = JSON.parse(await readFile(resolvePath(arg.slice(7)), 'utf8')) as Record<
      string,
      unknown
    >;
    if (
      !raw ||
      typeof raw.stage !== 'string' ||
      Object.keys(raw).some((key) => key !== 'stage' && key !== 'region') ||
      (raw.region !== undefined && typeof raw.region !== 'string')
    )
      throw new Error(
        'Target config accepts only a stage and optional region. The stack supplies all resources',
      );
    stage = raw.stage;
    if (typeof raw.region === 'string') region = raw.region;
  } else {
    throw new Error(`unknown --target ${arg}; use folder:<dir>, stage:<stage> or config:<file>`);
  }
  checkStage(stage, region);
  const outputs = await stackOutputs(stage, region, opts);
  const spec: TargetSpec = { kind: 'aws', from: 'stack-outputs', stage, region, ...outputs };
  checkSpec(spec);
  return spec;
}

function checkStage(stage: string, region: string) {
  if (!/^[a-z0-9-]{1,40}$/.test(stage)) throw new Error(`invalid stage ${JSON.stringify(stage)}`);
  if (!/^[a-z]{2}(-[a-z]+)+-\d$/.test(region))
    throw new Error(`invalid region ${JSON.stringify(region)}`);
}

function checkSpec(spec: TargetSpec): void {
  if (spec.kind !== 'aws') return;
  assertPlainTableName(spec.table);
  assertPlainBucketName(spec.bucket);
  checkStage(spec.stage, spec.region);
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
  if (spec.from !== 'stack-outputs' || !spec.ledger)
    throw new Error('Resolve the migration target from its stage stack');
  const now = await stackOutputs(spec.stage, spec.region, deps);
  if (now.table !== spec.table || now.tableArn !== spec.tableArn || now.bucket !== spec.bucket)
    throw new Error(`Stack ${stackName(spec.stage)} now outputs a different table or bucket`);
  if (now.ledger.cluster !== spec.ledger.cluster || now.ledger.secret !== spec.ledger.secret)
    throw new Error(`Stack ${stackName(spec.stage)} now outputs a different migration ledger`);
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

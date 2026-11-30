import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CloudFrontClient, CreateInvalidationCommand } from '@aws-sdk/client-cloudfront';
import {
  CloudWatchClient,
  DescribeAlarmsCommand,
  GetMetricDataCommand,
} from '@aws-sdk/client-cloudwatch';
import { CostExplorerClient, GetCostAndUsageCommand } from '@aws-sdk/client-cost-explorer';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import {
  BeginTransactionCommand,
  CommitTransactionCommand,
  ExecuteStatementCommand,
  RDSDataClient,
  RollbackTransactionCommand,
} from '@aws-sdk/client-rds-data';
import { SendMessageBatchCommand, SQSClient } from '@aws-sdk/client-sqs';
import { GetParameterCommand, GetParametersCommand, SSMClient } from '@aws-sdk/client-ssm';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { CfnTable } from 'aws-cdk-lib/aws-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DynamoKeyValueStore } from '../../src/server/adapters/dynamodb';
import { S3BlobStore } from '../../src/server/adapters/s3';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import { createMemoryStorage } from '../../src/server/adapters/memory';
import { adminRuntime, adminSecret } from '../../src/server/admin/lambda';
import { createAdminApp } from '../../src/server/admin/routes';
import { readPostgresContent } from '../../src/server/owner-db/content';
import { DataApi, OWNER_DATABASE } from '../../src/server/owner-db/data';
import { ingestHandler } from '../../src/server/owner-db/ingest';
import { migrate, readOwnerPassword } from '../../src/server/owner-db/migrate';
import { enqueueContent, relayHandler } from '../../src/server/owner-db/queue';
import { createAdminMetrics } from '../../src/server/admin/metrics';
import { ADMIN_KEY, createAdminSession } from '../../src/server/admin/sessions';
import { createApp } from '../../src/server/app';
import { ACCESS_TOKEN_URL, REQUEST_TOKEN_URL, type FetchLike } from '../../src/server/auth/x';
import { CloudFrontInvalidator } from '../../src/server/cdn';
import { DEFAULT_LIMITS } from '../../src/server/config';
import { S3ExportStore } from '../../src/server/exports';
import { fixtureCheck, loadOriginSecret, loadStageParameters } from '../../src/server/lambda';
import { silentLogger } from '../../src/server/logger';
import { DynamoRateLimiter } from '../../src/server/rate-limit';
import { runDeletionSweep } from '../../src/server/sweeper';
import type { SessionResponse } from '../../src/shared/types';
import { ADMIN_SESSION_COOKIE } from '../../src/shared/constants';
import { fakeDynamo, fakeS3 } from '../../tests/aws-fakes';
import { DEPLOY_REGION, stackName, stageConfig } from '../config';
import { LongTweetStack } from '../lib/longtweet-stack';
import { isAllowed, resolve, type PolicyStatement, type Request } from './iam-eval';

// Every AWS call the API's code makes, checked against the API role in the
// synthesized template. The real adapters run a whole journey (sign-up,
// sign in with X, publishing, export, deletion, health, the scheduled sweep,
// the cold start) against recording fakes; each recorded command becomes the
// IAM request AWS would authorize, and each must be allowed. A command this
// file does not know fails the test, so a new call cannot slip in unchecked.

const CDK_CONTEXT = (
  JSON.parse(readFileSync(new URL('../../cdk.json', import.meta.url), 'utf8')) as {
    context: Record<string, unknown>;
  }
).context;

let webAssetsDir: string;
let stack: LongTweetStack;
let grants: PolicyStatement[];
let roles: Record<string, PolicyStatement[]>;
let ownerEnv: Record<string, string>;
type DbConnection = { resourceArn: string; secretArn: string; database: string };
let adminDb: DbConnection;
let ingestDb: DbConnection;
let schemaDb: DbConnection;
let migrationSecretArn: string;
let queueArn: string;
let relayEnv: Record<string, string>;
let fallbackArn: string;
/** The function's environment variables, as tokens like {OriginSecret1234}. */
let fnEnv: Record<string, string>;

beforeAll(() => {
  webAssetsDir = mkdtempSync(path.join(tmpdir(), 'longtweet-web-'));
  mkdirSync(path.join(webAssetsDir, 'assets'));
  writeFileSync(path.join(webAssetsDir, 'index.html'), '<!doctype html><title>t</title>');
  writeFileSync(path.join(webAssetsDir, '404.html'), '<!doctype html><title>404</title>');
  const config = { ...stageConfig('staging'), adminCostExplorer: true };
  stack = new LongTweetStack(new App({ context: CDK_CONTEXT }), stackName(config.stage), {
    config,
    webAssetsDir,
    env: { account: '123456789012', region: DEPLOY_REGION },
  });
  const template = Template.fromStack(stack);
  const readEnv = (fn: NodejsFunction) => {
    const id = stack.getLogicalId(fn.node.defaultChild as never);
    const resource = template.findResources('AWS::Lambda::Function')[id] as {
      Properties: { Environment: { Variables: Record<string, unknown> } };
    };
    return Object.fromEntries(
      Object.entries(resource.Properties.Environment.Variables).map(([name, value]) => [
        name,
        resolve(value),
      ]),
    );
  };
  fnEnv = readEnv(stack.fn);
  ownerEnv = readEnv(stack.admin);
  queueArn = resolve(stack.resolve(stack.ownerDb.queue.queueArn) as unknown);
  const roleId = stack.getLogicalId(stack.fn.role?.node.defaultChild as never);
  const policies = Object.values(template.findResources('AWS::IAM::Policy')) as Array<{
    Properties: { Roles: unknown; PolicyDocument: { Statement: PolicyStatement[] } };
  }>;
  const grantsFor = (id: string) =>
    policies
      .filter((p) => JSON.stringify(p.Properties.Roles).includes(`"${id}"`))
      .flatMap((p) => p.Properties.PolicyDocument.Statement);
  const identity = grantsFor(roleId);
  const ownerFunction = (name: string) => {
    const child = stack.ownerDb.node.findChild(name);
    if (!(child instanceof NodejsFunction)) throw new Error(`Missing owner function ${name}`);
    return child;
  };
  const functions: [string, NodejsFunction][] = [
    ['admin', stack.admin],
    ['relay', ownerFunction('OwnerStream')],
    ['ingest', ownerFunction('OwnerIngest')],
    ['schema', ownerFunction('OwnerSchema')],
  ];
  relayEnv = readEnv(ownerFunction('OwnerStream'));
  const fallback = stack.ownerDb.node.findChild('RelayFallback');
  if (!(fallback instanceof CfnTable)) throw new Error('Missing relay fallback table');
  fallbackArn = resolve(stack.resolve(fallback.attrArn) as unknown);
  const connection = (env: Record<string, string>): DbConnection => ({
    resourceArn: env.OWNER_CLUSTER_ARN ?? '',
    secretArn: env.OWNER_SECRET_ARN ?? '',
    database: OWNER_DATABASE,
  });
  adminDb = connection(ownerEnv);
  ingestDb = connection(readEnv(ownerFunction('OwnerIngest')));
  const schemaEnv = readEnv(ownerFunction('OwnerSchema'));
  schemaDb = connection(schemaEnv);
  migrationSecretArn = schemaEnv.MIGRATION_DB_SECRET_ARN ?? '';
  roles = Object.fromEntries(
    functions.map(([name, fn]) => [
      name,
      grantsFor(stack.getLogicalId(fn.role?.node.defaultChild as never)),
    ]),
  );
  const bucketPolicy = Object.values(template.findResources('AWS::S3::BucketPolicy'))[0] as {
    Properties: { PolicyDocument: { Statement: PolicyStatement[] } };
  };
  const resourceBased = bucketPolicy.Properties.PolicyDocument.Statement.filter((s) =>
    JSON.stringify(s.Principal ?? {}).includes(`"${roleId}"`),
  );
  // Denies in the bucket policy that name everyone (such as TLS only) apply
  // to the API too; those naming another principal do not.
  const everyone = (principal: unknown) =>
    principal === '*' || JSON.stringify(principal) === '{"AWS":"*"}';
  const denies = bucketPolicy.Properties.PolicyDocument.Statement.filter(
    (s) => s.Effect === 'Deny' && everyone(s.Principal),
  );
  expect(denies.length).toBeGreaterThan(0);
  grants = [...identity, ...resourceBased, ...denies];
});

afterAll(() => rmSync(webAssetsDir, { recursive: true, force: true }));

const arn = {
  table: () => `{${stack.getLogicalId(stack.table.node.defaultChild as never)}.Arn}`,
  bucket: () => `{${stack.getLogicalId(stack.bucket.node.defaultChild as never)}.Arn}`,
  distribution: () => resolve(stack.resolve(stack.distribution.distributionArn) as unknown),
  alarm: (name: string) =>
    `arn:{AWS::Partition}:cloudwatch:{AWS::Region}:{AWS::AccountId}:alarm:${name}`,
  parameter: (name: string) =>
    `arn:{AWS::Partition}:ssm:{AWS::Region}:{AWS::AccountId}:parameter${name}`,
};

type Recorded = { command: string; input: unknown };

/** The IAM requests AWS makes for one SDK command. */
function iamRequests(call: Recorded, secrets: Record<string, string>): Request[] {
  const input = call.input as Record<string, unknown>;
  const object = (key: unknown) => `${arn.bucket()}/${String(key)}`;
  // The SDK always uses HTTPS.
  const tls = { 'aws:SecureTransport': 'true' };
  const table = input.TableName === relayEnv?.OWNER_RELAY_TABLE_NAME ? fallbackArn : arn.table();
  switch (call.command) {
    case 'GetItemCommand':
      return [{ action: 'dynamodb:GetItem', resource: table }];
    case 'PutItemCommand':
      return [{ action: 'dynamodb:PutItem', resource: table }];
    case 'DeleteItemCommand':
      return [{ action: 'dynamodb:DeleteItem', resource: table }];
    case 'UpdateItemCommand':
      return [
        {
          action: 'dynamodb:UpdateItem',
          resource: arn.table(),
          context: { 'dynamodb:LeadingKeys': (input.Key as { pk?: { S?: string } })?.pk?.S ?? '' },
        },
      ];
    case 'QueryCommand':
      return [{ action: 'dynamodb:Query', resource: table }];
    case 'TransactWriteItemsCommand': {
      // Authorized item by item.
      const items = input.TransactItems as Array<Record<string, unknown>>;
      return items.map((item) => {
        const kind = Object.keys(item)[0];
        const action = {
          Put: 'dynamodb:PutItem',
          Delete: 'dynamodb:DeleteItem',
          Update: 'dynamodb:UpdateItem',
          ConditionCheck: 'dynamodb:ConditionCheckItem',
        }[kind ?? ''];
        if (!action) throw new Error(`Unknown transaction item ${kind ?? ''}`);
        return { action, resource: arn.table() };
      });
    }
    case 'GetObjectCommand':
    case 'HeadObjectCommand':
      return [
        {
          action: input.VersionId === undefined ? 's3:GetObject' : 's3:GetObjectVersion',
          resource: object(input.Key),
          context: tls,
        },
      ];
    case 'PutObjectCommand':
      return [{ action: 's3:PutObject', resource: object(input.Key), context: tls }];
    case 'DeleteObjectCommand':
      return [
        {
          action: input.VersionId === undefined ? 's3:DeleteObject' : 's3:DeleteObjectVersion',
          resource: object(input.Key),
          context: tls,
        },
      ];
    case 'ListObjectsV2Command':
      return [
        {
          action: 's3:ListBucket',
          resource: arn.bucket(),
          context: {
            ...tls,
            ...(typeof input.Prefix === 'string' ? { 's3:prefix': input.Prefix } : {}),
          },
        },
      ];
    case 'ListObjectVersionsCommand':
      return [{ action: 's3:ListBucketVersions', resource: arn.bucket(), context: tls }];
    case 'CreateInvalidationCommand':
      return [{ action: 'cloudfront:CreateInvalidation', resource: arn.distribution() }];
    case 'GetMetricDataCommand':
      return [
        {
          action: 'cloudwatch:GetMetricData',
          resource: '*',
          context: { 'aws:RequestedRegion': DEPLOY_REGION },
        },
      ];
    case 'DescribeAlarmsCommand':
      return [
        {
          action: 'cloudwatch:DescribeAlarms',
          resource: arn.alarm(`${String(input.AlarmNamePrefix)}lambda-errors`),
          context: { 'aws:ResourceTag/longtweet:stage': 'staging' },
        },
      ];
    case 'GetCostAndUsageCommand':
      return [
        {
          action: 'ce:GetCostAndUsage',
          resource: String(input.BillingViewArn),
          context: { 'aws:RequestedRegion': DEPLOY_REGION },
        },
      ];
    case 'GetParameterCommand':
      return [{ action: 'ssm:GetParameter', resource: arn.parameter(String(input.Name)) }];
    case 'ExecuteStatementCommand':
    case 'BeginTransactionCommand':
    case 'CommitTransactionCommand':
    case 'RollbackTransactionCommand':
      return [
        {
          action: `rds-data:${call.command.replace(/Command$/, '')}`,
          resource: String(input.resourceArn),
        },
        { action: 'secretsmanager:GetSecretValue', resource: String(input.secretArn) },
      ];
    case 'SendMessageBatchCommand':
      return [{ action: 'sqs:SendMessage', resource: queueArn }];
    case 'GetParametersCommand':
      return (input.Names as string[]).map((name) => ({
        action: 'ssm:GetParameters',
        resource: arn.parameter(name),
      }));
    case 'GetSecretValueCommand': {
      const id = secrets[String(input.SecretId)];
      if (!id) throw new Error(`Unknown secret ${String(input.SecretId)}`);
      return [{ action: 'secretsmanager:GetSecretValue', resource: id }];
    }
    default:
      throw new Error(`api-permissions.test.ts does not know ${call.command}: add it`);
  }
}

/** Runs the API's whole repertoire against recording fakes and returns every command sent. */
async function recordJourney(): Promise<{ calls: Recorded[]; secrets: Record<string, string> }> {
  const bucket = 'site-bucket';
  const dynamo = fakeDynamo({ pageSize: 100 });
  // The API role's own S3 view: ListBucket only under its prefixes.
  const s3 = fakeS3(bucket, { listPrefixes: ['posts/', 'content/', 'exports/'] });
  s3.client.config.credentials = () =>
    Promise.resolve({ accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'example-secret' });
  const cloudfrontClient = new CloudFrontClient({ region: 'us-east-1' });
  const cloudfront = mockClient(cloudfrontClient);
  cloudfront.on(CreateInvalidationCommand).resolves({});

  // Cold start: stage parameters and secrets.
  const ssmClient = new SSMClient({ region: 'us-east-1' });
  const ssm = mockClient(ssmClient);
  ssm.on(GetParametersCommand).resolves({ Parameters: [] });
  const secretsClient = new SecretsManagerClient({ region: 'us-east-1' });
  const secretsMock = mockClient(secretsClient);
  const enrollmentToken = 'synthetic-admin-token-for-policy-test';
  secretsMock.on(GetSecretValueCommand).resolves({ SecretString: enrollmentToken });
  // The secret ids the function gets in its environment (tokens here).
  const secretRefs: Record<string, string> = {};
  for (const name of ['ORIGIN_SECRET_ARN', 'STATE_SECRET_ARN']) {
    const ref = fnEnv[name] ?? '';
    expect(ref, name).toMatch(/^\{.+\}$/);
    secretRefs[ref] = ref;
    await loadOriginSecret(secretsClient, ref);
  }
  await loadStageParameters(ssmClient, fnEnv.SSM_PREFIX ?? '');

  const kv = new DynamoKeyValueStore({ client: dynamo.client, tableName: 'table' });
  const blobs = new S3BlobStore({ client: s3.client, bucket });
  const cdn = new CloudFrontInvalidator({ client: cloudfrontClient, distributionId: 'E123' });
  let now = Date.parse('2026-11-30T12:00:00Z');
  const clock = () => now;
  const fetch = vi.fn<FetchLike>((url) => {
    if (url === REQUEST_TOKEN_URL) {
      return Promise.resolve(
        new Response('oauth_token=req&oauth_token_secret=s&oauth_callback_confirmed=true'),
      );
    }
    if (url === ACCESS_TOKEN_URL) {
      return Promise.resolve(
        new Response('oauth_token=u&oauth_token_secret=us&user_id=42&screen_name=someone'),
      );
    }
    return Promise.resolve(Response.json({ id_str: '42', screen_name: 'someone' }));
  });
  const app = createApp({
    kv,
    blobs,
    exports: new S3ExportStore({ client: s3.client, bucket }),
    checkFixture: fixtureCheck(s3.client, bucket),
    rateLimiter: new DynamoRateLimiter({ client: dynamo.client, tableName: 'table' }),
    cdn,
    config: {
      stage: 'staging',
      siteName: 'Long Tweet',
      siteUrl: 'https://staging.example',
      signups: 'open',
      x: { consumerKey: 'ck', consumerSecret: 'cs' },
      limits: { ...DEFAULT_LIMITS, exportPartMaxPosts: 1 },
    },
    logger: silentLogger,
    fetch,
    now: clock,
    requestInfo: () => ({ ip: '203.0.113.7' }),
  });
  const call = async (method: string, url: string, body?: unknown, token?: string) => {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (method === 'POST') headers.Origin = 'https://staging.example';
    if (token) headers.Authorization = `Bearer ${token}`;
    return app.request(`https://staging.example${url}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  };
  const ok = async (response: Promise<Response>, status = 200) => {
    const settled = await response;
    expect(settled.status).toBe(status);
    return settled;
  };

  await blobs.put('posts/healthchk', '<p>fixture</p>');
  await ok(call('GET', '/api/health'));
  await ok(call('GET', '/api/health?deep=1'));
  await ok(call('GET', '/api/config'));

  // Local accounts.
  const me = (await (
    await ok(
      call('POST', '/api/auth/local/sign-up', { handle: 'rico', password: 'a long password' }),
      201,
    )
  ).json()) as SessionResponse;
  await ok(
    call('POST', '/api/auth/local/sign-in', { handle: 'rico', password: 'a long password' }),
  );
  await ok(call('GET', '/api/me', undefined, me.token));

  // Sign in with X.
  const { state } = (await (await ok(call('POST', '/api/auth/x/start', {}))).json()) as {
    state: string;
  };
  const x = (await (
    await ok(call('POST', '/api/auth/x/callback', { state, oauthToken: 'req', oauthVerifier: 'v' }))
  ).json()) as SessionResponse;

  // Publishing, listing, export, deleting a post.
  const ids: string[] = [];
  for (let i = 0; i < 3; i++) {
    const response = await ok(
      call(
        'POST',
        '/api/posts',
        { title: `T${i}`, markdown: 'Body', lang: 'en', uiLocale: 'en' },
        me.token,
      ),
      201,
    );
    ids.push(((await response.json()) as { id: string }).id);
  }
  await ok(call('GET', '/api/posts', undefined, me.token));
  let after: string | null = null;
  do {
    const query: string = after === null ? '' : `?after=${encodeURIComponent(after)}`;
    const part = (await (
      await ok(call('GET', `/api/me/export${query}`, undefined, me.token))
    ).json()) as {
      next: string | null;
    };
    after = part.next;
  } while (after !== null);
  await ok(call('DELETE', `/api/posts/${ids[0] ?? ''}`, undefined, me.token), 204);
  await ok(call('POST', '/api/auth/sign-out', undefined, x.token), 204);

  // Account deletion, finished by the request.
  await ok(call('DELETE', '/api/me', undefined, me.token), 204);

  // A deletion and a dead publish, finished by the scheduled sweep.
  const second = (await (
    await ok(
      call('POST', '/api/auth/local/sign-up', { handle: 'other', password: 'a long password' }),
      201,
    )
  ).json()) as SessionResponse;
  await ok(
    call(
      'POST',
      '/api/posts',
      { title: 'T', markdown: 'Body', lang: 'en', uiLocale: 'en' },
      second.token,
    ),
    201,
  );
  await kv.set('publishing/dead00000', {
    authorId: second.user.id,
    startedAt: new Date(now).toISOString(),
  });
  await kv.set('deletions/' + second.user.id, {
    userId: second.user.id,
    userCreatedAt: second.user.createdAt,
    provider: 'local',
    handle: 'other',
    startedAt: new Date(now).toISOString(),
    touchedAt: new Date(now).toISOString(),
    runs: 0,
    failedRuns: 0,
    postsRemoved: 0,
  });
  now += 10 * 60_000;
  await runDeletionSweep({ kv, blobs, cdn }, silentLogger, 'staging', clock);

  const calls: Recorded[] = [
    ...dynamo.calls(),
    ...s3.calls(),
    ...cloudfront.calls().map((c) => {
      const command = c.args[0] as { constructor: { name: string }; input: unknown };
      return { command: command.constructor.name, input: command.input };
    }),
    ...ssm.calls().map((c) => ({
      command: 'GetParametersCommand',
      input: (c.args[0] as { input: unknown }).input,
    })),
    ...secretsMock.calls().map((c) => ({
      command: 'GetSecretValueCommand',
      input: (c.args[0] as { input: unknown }).input,
    })),
  ];
  // Readers follow the presigned export links with the function's credentials.
  for (const put of s3.calls().filter((c) => c.command === 'PutObjectCommand')) {
    const key = (put.input as { Key: string }).Key;
    if (key.startsWith('exports/'))
      calls.push({ command: 'GetObjectCommand', input: { Key: key } });
  }
  cloudfront.restore();
  ssm.restore();
  secretsMock.restore();
  return { calls, secrets: secretRefs };
}

describe('the API role allows every AWS call the API makes', () => {
  it('walks every command of a full journey and finds each one allowed', async () => {
    const { calls, secrets } = await recordJourney();
    const commands = new Set(calls.map((c) => c.command));
    // The journey covers what matters: transactions with condition checks,
    // conditional writes, the exact-key listing behind a 403, and the rest.
    for (const expected of [
      'GetItemCommand',
      'PutItemCommand',
      'DeleteItemCommand',
      'UpdateItemCommand',
      'QueryCommand',
      'TransactWriteItemsCommand',
      'GetObjectCommand',
      'HeadObjectCommand',
      'PutObjectCommand',
      'DeleteObjectCommand',
      'ListObjectsV2Command',
      'CreateInvalidationCommand',
      'GetParametersCommand',
      'GetSecretValueCommand',
    ]) {
      expect(commands, expected).toContain(expected);
    }
    expect(
      calls.some(
        (c) =>
          c.command === 'TransactWriteItemsCommand' &&
          JSON.stringify(c.input).includes('ConditionCheck'),
      ),
    ).toBe(true);

    const denied = calls.flatMap((c) =>
      iamRequests(c, secrets)
        .filter((request) => !isAllowed(grants, request))
        .map(
          (request) =>
            `${c.command}: ${request.action} on ${request.resource} ${JSON.stringify(request.context ?? {})}`,
        ),
    );
    expect(denied).toEqual([]);
  });

  it('restricts alarms by stage and Region and costs to the selected billing view', () => {
    for (const [action, resource, context] of [
      [
        'cloudwatch:DescribeAlarms',
        arn.alarm('LongTweet-production-lambda-errors'),
        { 'aws:ResourceTag/longtweet:stage': 'production' },
      ],
      [
        'cloudwatch:DescribeAlarms',
        arn.alarm('LongTweet-staging-other-lambda-errors'),
        { 'aws:ResourceTag/longtweet:stage': 'staging-other' },
      ],
      ['cloudwatch:GetMetricData', '*', { 'aws:RequestedRegion': 'us-west-2' }],
      [
        'ce:GetCostAndUsage',
        `${ownerEnv.ADMIN_BILLING_VIEW_ARN ?? ''}-other`,
        { 'aws:RequestedRegion': DEPLOY_REGION },
      ],
    ] as const) {
      expect(isAllowed(roles.admin ?? [], { action, resource, context })).toBe(false);
    }
  });

  it('would catch a missing grant (the check is not vacuous)', () => {
    const withoutConditionCheck = grants.map((s) => ({
      ...s,
      Action: Array.isArray(s.Action)
        ? s.Action.filter((a) => a !== 'dynamodb:ConditionCheckItem')
        : s.Action,
    }));
    expect(
      isAllowed(withoutConditionCheck, {
        action: 'dynamodb:ConditionCheckItem',
        resource: arn.table(),
      }),
    ).toBe(false);
    expect(
      isAllowed(grants, { action: 'dynamodb:ConditionCheckItem', resource: arn.table() }),
    ).toBe(true);
    expect(() => iamRequests({ command: 'ScanCommand', input: {} }, {})).toThrow(/add it/);
  });
});

describe('the owner roles grant only the AWS commands their functions use', () => {
  const record = (args: { args: unknown[] }): Recorded => {
    const command = args.args[0] as { constructor: { name: string }; input: unknown };
    return { command: command.constructor.name, input: command.input };
  };

  function check(role: string, calls: Recorded[], secrets: Record<string, string> = {}) {
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      for (const request of iamRequests(call, secrets)) {
        expect(isAllowed(roles[role] ?? [], request), request.action).toBe(true);
        if (
          request.action.startsWith('rds-data:') ||
          request.action.startsWith('sqs:') ||
          [adminDb.secretArn, ingestDb.secretArn, schemaDb.secretArn, migrationSecretArn].includes(
            request.resource,
          )
        ) {
          expect(isAllowed(grants, request), request.action).toBe(false);
        }
      }
    }
  }

  it('checks the isolated admin API and its one rate-limit partition', async () => {
    const watchClient = new CloudWatchClient({ region: DEPLOY_REGION });
    const watch = mockClient(watchClient);
    watch.on(GetMetricDataCommand).resolves({ MetricDataResults: [] });
    watch.on(DescribeAlarmsCommand).resolves({
      MetricAlarms: [{ AlarmName: 'LongTweet-staging-lambda-errors', StateValue: 'OK' }],
    });
    const ceClient = new CostExplorerClient({ region: DEPLOY_REGION });
    const ce = mockClient(ceClient);
    ce.on(GetCostAndUsageCommand).resolves({ ResultsByTime: [] });

    const ssmClient = new SSMClient({ region: DEPLOY_REGION });
    const ssm = mockClient(ssmClient);
    ssm
      .on(GetParameterCommand)
      .resolves({ Parameter: { Value: '{"siteUrl":"https://staging.example"}' } });
    const secretsClient = new SecretsManagerClient({ region: DEPLOY_REGION });
    const secrets = mockClient(secretsClient);
    const fakeToken = 'synthetic-owner-policy-token-unused';
    secrets.on(GetSecretValueCommand).resolves({ SecretString: fakeToken });
    const rds = new RDSDataClient({ region: DEPLOY_REGION });
    const sql = mockClient(rds);
    sql.on(ExecuteStatementCommand).resolves({ records: [[{ stringValue: '{}' }]] });
    const dynamo = fakeDynamo();
    const db = new DataApi(rds, adminDb);
    const { kv } = createMemoryStorage();
    const owner = { generation: 'test-owner', keys: [] };
    await kv.set(ADMIN_KEY, owner);
    const { token } = await createAdminSession(kv, owner, Date.now());
    const runtime = await adminRuntime(ssmClient, ownerEnv.RUNTIME_PARAMETER ?? '');
    const origin = runtime.siteUrl ?? '';
    const originSecret = await adminSecret(secretsClient, ownerEnv.ORIGIN_SECRET_ARN ?? '');
    const metrics = createAdminMetrics({
      stage: 'staging',
      distributionId: 'E123',
      billingViewArn: ownerEnv.ADMIN_BILLING_VIEW_ARN,
      cloudWatch: watchClient,
      costExplorer: ceClient,
    });
    const app = createAdminApp({
      kv,
      originSecret,
      config: {
        origin,
        enrollmentToken: () =>
          adminSecret(secretsClient, ownerEnv.ADMIN_ENROLLMENT_SECRET_ARN ?? ''),
        readContent: (now) => readPostgresContent(db, now),
        metrics: () => Promise.resolve(metrics),
      },
      rateLimiter: new DynamoRateLimiter({ client: dynamo.client, tableName: 'table' }),
      ip: () => '203.0.113.7',
      now: Date.now,
    });
    const headers = { 'x-origin-verify': originSecret, Cookie: `${ADMIN_SESSION_COOKIE}=${token}` };
    const enroll = await app.request(origin + '/api/admin-auth/enroll/options', {
      method: 'POST',
      headers: { ...headers, Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: fakeToken }),
    });
    expect(enroll.status).toBe(200);
    for (const route of ['content', 'traffic/24h', 'cost', 'health']) {
      expect((await app.request(`${origin}/api/admin/${route}`, { headers })).status).toBe(200);
    }
    const refs: Record<string, string> = {};
    for (const name of ['ORIGIN_SECRET_ARN', 'ADMIN_ENROLLMENT_SECRET_ARN']) {
      const ref = ownerEnv[name] ?? '';
      refs[ref] = ref;
    }
    const calls = [
      ...dynamo.calls(),
      ...[...secrets.calls(), ...ssm.calls(), ...watch.calls(), ...ce.calls(), ...sql.calls()].map(
        record,
      ),
    ];
    expect(calls.map((call) => call.command)).toEqual(
      expect.arrayContaining([
        'GetParameterCommand',
        'GetSecretValueCommand',
        'GetMetricDataCommand',
        'GetCostAndUsageCommand',
        'DescribeAlarmsCommand',
        'ExecuteStatementCommand',
        'UpdateItemCommand',
      ]),
    );
    check('admin', calls, refs);
    expect(
      isAllowed(roles.admin ?? [], {
        action: 'dynamodb:UpdateItem',
        resource: arn.table(),
        context: { 'dynamodb:LeadingKeys': 'users' },
      }),
    ).toBe(false);
  });

  it('checks the ingest, relay and schema SQL commands against separate roles', async () => {
    const rds = new RDSDataClient({ region: DEPLOY_REGION });
    const sql = mockClient(rds);
    sql.on(ExecuteStatementCommand).resolves({});
    sql.on(BeginTransactionCommand).resolves({ transactionId: 'policy-test-transaction' });
    sql.on(CommitTransactionCommand).resolves({});
    sql.on(RollbackTransactionCommand).resolves({});
    await ingestHandler(new DataApi(rds, ingestDb))({ maintenance: true });
    check('ingest', sql.calls().map(record));
    sql.resetHistory();
    const db = new DataApi(rds, schemaDb);
    const secrets = new SecretsManagerClient({ region: DEPLOY_REGION });
    const reads = mockClient(secrets);
    reads.on(GetSecretValueCommand, { SecretId: adminDb.secretArn }).resolves({
      SecretString: JSON.stringify({ username: 'longtweet_admin', password: 'fixture-admin' }),
    });
    reads.on(GetSecretValueCommand, { SecretId: ingestDb.secretArn }).resolves({
      SecretString: JSON.stringify({ username: 'longtweet_ingest', password: 'fixture-ingest' }),
    });
    reads.on(GetSecretValueCommand, { SecretId: migrationSecretArn }).resolves({
      SecretString: JSON.stringify({
        username: 'longtweet_migration',
        password: 'fixture-migration',
      }),
    });
    await migrate(db, [{ id: 'policy-example', sql: 'SELECT 1' }], {
      admin: await readOwnerPassword(secrets, adminDb.secretArn, 'longtweet_admin'),
      ingest: await readOwnerPassword(secrets, ingestDb.secretArn, 'longtweet_ingest'),
      migration: await readOwnerPassword(secrets, migrationSecretArn, 'longtweet_migration'),
    });
    sql.on(ExecuteStatementCommand, { sql: 'SELECT failure' }).rejects(new Error('Fake SQL error'));
    await expect(migrate(db, [{ id: 'policy-invalid', sql: 'SELECT failure' }])).rejects.toThrow(
      'Fake SQL error',
    );
    expect(
      sql
        .calls()
        .map(record)
        .map((call) => call.command),
    ).toEqual(
      expect.arrayContaining([
        'ExecuteStatementCommand',
        'BeginTransactionCommand',
        'CommitTransactionCommand',
        'RollbackTransactionCommand',
      ]),
    );
    const refs = Object.fromEntries(
      [adminDb.secretArn, ingestDb.secretArn, migrationSecretArn].map((arn) => [arn, arn]),
    );
    check('schema', [...sql.calls(), ...reads.calls()].map(record), refs);
    const statements = sql
      .commandCalls(ExecuteStatementCommand)
      .map(({ args }) => args[0].input.sql);
    expect(statements[0]).toContain('pg_advisory_xact_lock');
    expect(statements[1]).toContain('CREATE TABLE IF NOT EXISTS schema_migrations');

    const sqs = new SQSClient({ region: DEPLOY_REGION });
    const queue = mockClient(sqs);
    queue.on(SendMessageBatchCommand).resolves({});
    await enqueueContent(
      sqs,
      'policy-test-queue',
    )([
      {
        kind: 'account_created',
        entity_id: 'test-writer',
        provider: 'local',
        created_at: '2026-11-30T12:00:00Z',
        occurred_at: '2026-11-30T12:00:00Z',
      },
    ]);
    check('relay', queue.calls().map(record));
    expect(
      isAllowed(roles.ingest ?? [], {
        action: 'rds-data:BeginTransaction',
        resource: ingestDb.resourceArn,
      }),
    ).toBe(false);
  });

  it('keeps all database credentials from publish and the other runtime roles', () => {
    expect(migrationSecretArn).not.toBe('');
    expect(
      new Set([adminDb.secretArn, ingestDb.secretArn, schemaDb.secretArn, migrationSecretArn]).size,
    ).toBe(4);
    for (const [id, connection] of Object.entries({
      admin: adminDb,
      ingest: ingestDb,
      schema: schemaDb,
      migration: { secretArn: migrationSecretArn },
    })) {
      const request = { action: 'secretsmanager:GetSecretValue', resource: connection.secretArn };
      expect(isAllowed(grants, request)).toBe(false);
      for (const role of ['admin', 'ingest', 'relay']) {
        expect(isAllowed(roles[role] ?? [], request), role).toBe(role === id);
      }
    }
  });

  it('lets only the relay save and drain its private fallback table', async () => {
    const tableName = relayEnv.OWNER_RELAY_TABLE_NAME;
    if (!tableName) throw new Error('Missing relay table in the function environment');
    const dynamo = fakeDynamo();
    const fallback = new DynamoKeyValueStore({ client: dynamo.client, tableName });
    const sqs = new SQSClient({ region: DEPLOY_REGION });
    const queue = mockClient(sqs);
    queue.on(SendMessageBatchCommand).resolves({
      Failed: [{ Id: '0', Code: 'ServiceUnavailable', SenderFault: false }],
    });
    const relay = relayHandler(enqueueContent(sqs, 'policy-test-queue'), fallback);
    await relay({
      Records: [
        {
          eventSourceARN: 'arn:aws:dynamodb:us-east-1:123456789012:table/example/stream/2026-11-30',
          dynamodb: {
            ApproximateCreationDateTime: 1_795_998_600,
            SequenceNumber: '10',
            Keys: { pk: { S: 'users' }, sk: { S: 'test-writer' } },
            OldImage: {
              v: {
                S: JSON.stringify({
                  id: 'test-writer',
                  provider: 'local',
                  createdAt: '2026-11-30T12:00:00Z',
                }),
              },
            },
          },
        },
      ],
    });
    queue.on(SendMessageBatchCommand).resolves({});
    await relay({ replay: true });
    const calls = dynamo.calls();
    expect(calls.map(({ command }) => command)).toEqual([
      'PutItemCommand',
      'QueryCommand',
      'GetItemCommand',
      'DeleteItemCommand',
    ]);
    check('relay', calls);
    for (const call of calls) {
      for (const request of iamRequests(call, {})) {
        expect(isAllowed(grants, request)).toBe(false);
        expect(isAllowed(roles.admin ?? [], request)).toBe(false);
        expect(isAllowed(roles.ingest ?? [], request)).toBe(false);
        expect(isAllowed(roles.relay ?? [], { ...request, resource: arn.table() })).toBe(false);
      }
    }
  });
});

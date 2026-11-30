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
import { GetParametersCommand, SSMClient } from '@aws-sdk/client-ssm';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { mockClient } from 'aws-sdk-client-mock';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DynamoKeyValueStore } from '../../src/server/adapters/dynamodb';
import { S3BlobStore } from '../../src/server/adapters/s3';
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
  const fnId = stack.getLogicalId(stack.fn.node.defaultChild as never);
  const fn = template.findResources('AWS::Lambda::Function')[fnId] as {
    Properties: { Environment: { Variables: Record<string, unknown> } };
  };
  fnEnv = Object.fromEntries(
    Object.entries(fn.Properties.Environment.Variables).map(([name, value]) => [
      name,
      resolve(value),
    ]),
  );
  const roleId = stack.getLogicalId(stack.fn.role?.node.defaultChild as never);
  const policies = Object.values(template.findResources('AWS::IAM::Policy')) as Array<{
    Properties: { Roles: unknown; PolicyDocument: { Statement: PolicyStatement[] } };
  }>;
  const identity = policies
    .filter((p) => JSON.stringify(p.Properties.Roles).includes(`"${roleId}"`))
    .flatMap((p) => p.Properties.PolicyDocument.Statement);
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
  switch (call.command) {
    case 'GetItemCommand':
      return [{ action: 'dynamodb:GetItem', resource: arn.table() }];
    case 'PutItemCommand':
      return [{ action: 'dynamodb:PutItem', resource: arn.table() }];
    case 'DeleteItemCommand':
      return [{ action: 'dynamodb:DeleteItem', resource: arn.table() }];
    case 'UpdateItemCommand':
      return [{ action: 'dynamodb:UpdateItem', resource: arn.table() }];
    case 'QueryCommand':
      return [{ action: 'dynamodb:Query', resource: arn.table() }];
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

  const watchClient = new CloudWatchClient({ region: DEPLOY_REGION });
  const watch = mockClient(watchClient);
  watch.on(GetMetricDataCommand).resolves({ MetricDataResults: [] });
  watch.on(DescribeAlarmsCommand).resolves({
    MetricAlarms: [{ AlarmName: 'LongTweet-staging-lambda-errors', StateValue: 'OK' }],
  });
  const ceClient = new CostExplorerClient({ region: DEPLOY_REGION });
  const ce = mockClient(ceClient);
  ce.on(GetCostAndUsageCommand).resolves({ ResultsByTime: [] });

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
  for (const name of ['ORIGIN_SECRET_ARN', 'STATE_SECRET_ARN', 'ADMIN_ENROLLMENT_SECRET_ARN']) {
    const ref = fnEnv[name] ?? '';
    expect(ref, name).toMatch(/^\{.+\}$/);
    secretRefs[ref] = ref;
    if (name !== 'ADMIN_ENROLLMENT_SECRET_ARN') await loadOriginSecret(secretsClient, ref);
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
  const metrics = createAdminMetrics({
    stage: 'staging',
    distributionId: 'E123',
    billingViewArn: fnEnv.ADMIN_BILLING_VIEW_ARN,
    cloudWatch: watchClient,
    costExplorer: ceClient,
    now: clock,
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
    admin: {
      origin: 'https://staging.example',
      enrollmentToken: () =>
        loadOriginSecret(secretsClient, fnEnv.ADMIN_ENROLLMENT_SECRET_ARN ?? ''),
      metrics: () => Promise.resolve(metrics),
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

  await ok(call('POST', '/api/admin-auth/enroll/options', { token: enrollmentToken }));
  await ok(call('GET', '/api/admin/content'), 401);
  const owner = { generation: 'policy-test-owner', keys: [] };
  await kv.set(ADMIN_KEY, owner);
  const { token } = await createAdminSession(kv, owner, now);
  for (const route of ['content', 'traffic/24h', 'cost', 'health']) {
    await ok(call('GET', `/api/admin/${route}`, undefined, token));
  }

  const calls: Recorded[] = [
    ...dynamo.calls(),
    ...s3.calls(),
    ...[...cloudfront.calls(), ...watch.calls(), ...ce.calls()].map((c) => {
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
  watch.restore();
  ce.restore();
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
      'GetMetricDataCommand',
      'DescribeAlarmsCommand',
      'GetCostAndUsageCommand',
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
        `${fnEnv.ADMIN_BILLING_VIEW_ARN ?? ''}-other`,
        { 'aws:RequestedRegion': DEPLOY_REGION },
      ],
    ] as const) {
      expect(isAllowed(grants, { action, resource, context })).toBe(false);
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

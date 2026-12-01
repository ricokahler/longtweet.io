import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { App } from 'aws-cdk-lib';
import { CachePolicy } from 'aws-cdk-lib/aws-cloudfront';
import { ADMIN_SESSION_COOKIE } from '../../src/shared/constants';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEPLOY_REGION, stackName, stageConfig, type StageConfig } from '../config';
import { LongTweetStack } from '../lib/longtweet-stack';
import { DeleteObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { fakeS3, type FakeS3 } from '../../tests/aws-fakes';
import { isAllowed, resolve, type PolicyStatement } from './iam-eval';

// CDK assertion tests: synthesize the stack and check the CloudFormation
// template for the properties the design depends on.

let webAssetsDir: string;

// Synthesize with the same feature flags the CDK CLI uses (cdk.json).
const CDK_CONTEXT = (
  JSON.parse(readFileSync(new URL('../../cdk.json', import.meta.url), 'utf8')) as {
    context: Record<string, unknown>;
  }
).context;

function synth(config: StageConfig, onStack?: (stack: LongTweetStack) => void) {
  const app = new App({ context: CDK_CONTEXT });
  const stack = new LongTweetStack(app, stackName(config.stage), {
    config,
    webAssetsDir,
    env: { account: '123456789012', region: DEPLOY_REGION },
    monitoring: onStack,
  });
  return { stack, template: Template.fromStack(stack) };
}

type Statement = {
  Effect: string;
  Action: string | string[];
  Resource: unknown;
  Principal?: unknown;
  Condition?: unknown;
  Sid?: string;
};

function resourcesOfType(
  template: Template,
  type: string,
): Record<string, { Properties: Record<string, unknown> } & Record<string, unknown>> {
  return template.findResources(type) as Record<
    string,
    { Properties: Record<string, unknown> } & Record<string, unknown>
  >;
}

function only<T>(record: Record<string, T>): [string, T] {
  const entries = Object.entries(record);
  expect(entries).toHaveLength(1);
  return entries[0] as [string, T];
}

function json(value: unknown): string {
  return JSON.stringify(value);
}

/** The logical id of the one resource of `type` whose id starts with `prefix`. */
function logicalIdOf(template: Template, type: string, prefix: string): string {
  const ids = Object.keys(resourcesOfType(template, type)).filter((id) => id.startsWith(prefix));
  expect(ids, `${type} ${prefix}`).toHaveLength(1);
  return ids[0] ?? '';
}

let template: Template;
let stack: LongTweetStack;
let monitoringCalledWith: LongTweetStack | undefined;

beforeAll(() => {
  webAssetsDir = mkdtempSync(path.join(tmpdir(), 'longtweet-web-'));
  mkdirSync(path.join(webAssetsDir, 'assets'));
  writeFileSync(path.join(webAssetsDir, 'index.html'), '<!doctype html><title>t</title>');
  writeFileSync(path.join(webAssetsDir, '404.html'), '<!doctype html><title>404</title>');
  writeFileSync(path.join(webAssetsDir, 'assets', 'index-abc.js'), 'console.log(1)');
  ({ stack, template } = synth(stageConfig('staging'), (s) => (monitoringCalledWith = s)));
});

afterAll(() => rmSync(webAssetsDir, { recursive: true, force: true }));

describe('site bucket', () => {
  it('is private, encrypted, versioned, TLS-only and retained', () => {
    template.hasResource('AWS::S3::Bucket', {
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: Match.objectLike({
        PublicAccessBlockConfiguration: {
          BlockPublicAcls: true,
          BlockPublicPolicy: true,
          IgnorePublicAcls: true,
          RestrictPublicBuckets: true,
        },
        VersioningConfiguration: { Status: 'Enabled' },
        BucketEncryption: {
          ServerSideEncryptionConfiguration: [
            { ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } },
          ],
        },
        OwnershipControls: { Rules: [{ ObjectOwnership: 'BucketOwnerEnforced' }] },
      }),
    });
    const policy = json(template.findResources('AWS::S3::BucketPolicy'));
    expect(policy).toContain('"aws:SecureTransport":"false"');
  });

  it('has no website hosting and no access logging', () => {
    const [, bucket] = only(resourcesOfType(template, 'AWS::S3::Bucket'));
    expect(bucket.Properties.WebsiteConfiguration).toBeUndefined();
    expect(bucket.Properties.LoggingConfiguration).toBeUndefined();
  });

  it('deletes export archives after one day', () => {
    template.hasResourceProperties('AWS::S3::Bucket', {
      LifecycleConfiguration: {
        Rules: Match.arrayWith([
          Match.objectLike({ Prefix: 'exports/', ExpirationInDays: 1, Status: 'Enabled' }),
        ]),
      },
    });
  });

  it('expires old versions after 30 days', () => {
    template.hasResourceProperties('AWS::S3::Bucket', {
      LifecycleConfiguration: {
        Rules: Match.arrayWith([
          Match.objectLike({
            NoncurrentVersionExpiration: { NoncurrentDays: 30 },
            Status: 'Enabled',
          }),
        ]),
      },
    });
  });
});

describe('bucket policy', () => {
  function statements(): Statement[] {
    const [, policy] = only(resourcesOfType(template, 'AWS::S3::BucketPolicy'));
    return (policy.Properties.PolicyDocument as { Statement: Statement[] }).Statement;
  }

  it('lets only this distribution read the bucket, through Origin Access Control', () => {
    const read = statements().filter(
      (s) => s.Effect === 'Allow' && json(s.Principal).includes('cloudfront.amazonaws.com'),
    );
    expect(read).toHaveLength(1);
    expect(read[0]?.Action).toBe('s3:GetObject');
    expect(json(read[0]?.Condition)).toContain('AWS:SourceArn');
    expect(json(read[0]?.Condition)).toContain('distribution/');
    const anyoneAllowed = statements().filter(
      (s) => s.Effect === 'Allow' && json(s.Principal).includes('"*"'),
    );
    expect(anyoneAllowed).toEqual([]);
  });

  it('never lets CloudFront read post bodies under content/', () => {
    const deny = statements().find((s) => s.Sid === 'DenyCloudFrontContent');
    expect(deny).toMatchObject({ Effect: 'Deny', Action: 's3:GetObject' });
    expect(json(deny?.Resource)).toContain('/content/*');
  });

  it('refuses the site deployment role anything outside app/', () => {
    const deny = statements().find((s) => s.Sid === 'DenySiteDeployOutsideApp');
    expect(deny).toMatchObject({ Effect: 'Deny' });
    expect(deny?.Action).toEqual(
      expect.arrayContaining(['s3:PutObject', 's3:DeleteObject', 's3:DeleteObjectVersion']),
    );
    expect(json((deny as { NotResource?: unknown } | undefined)?.NotResource)).toContain('/app/*');
    expect(json(deny?.Principal)).toContain(
      stack.getLogicalId(stack.siteDeployRole.node.defaultChild as never),
    );
  });
});

describe('site deployment', () => {
  it('only writes under app/; keeps old hashed assets, replaces and prunes only unhashed files', () => {
    const deployments = Object.values(resourcesOfType(template, 'Custom::CDKBucketDeployment'));
    const byPrefix = (prefix: string) =>
      deployments.find((d) => d.Properties.DestinationBucketKeyPrefix === prefix);
    expect(deployments.map((d) => d.Properties.DestinationBucketKeyPrefix).sort()).toEqual([
      'app/',
      'app/assets/',
    ]);
    expect(byPrefix('app/assets/')?.Properties.Prune).toBe(false);
    expect(byPrefix('app/')?.Properties.Prune).toBe(true);
    expect(byPrefix('app/')?.Properties.Exclude).toEqual(['assets/*']);
  });

  it('marks hashed assets immutable and the app shell revalidating', () => {
    const deployments = Object.values(resourcesOfType(template, 'Custom::CDKBucketDeployment'));
    const byPrefix = (prefix: string) =>
      deployments.find((d) => d.Properties.DestinationBucketKeyPrefix === prefix);
    expect(json(byPrefix('app/assets/')?.Properties.SystemMetadata)).toContain('immutable');
    expect(json(byPrefix('app/')?.Properties.SystemMetadata)).toContain('must-revalidate');
  });
});

describe('effective IAM grants', () => {
  const bucketArn = () => `{${stack.getLogicalId(stack.bucket.node.defaultChild as never)}.Arn}`;
  const object = (key: string) => `${bucketArn()}/${key}`;
  const distributionArn = () =>
    resolve(stack.resolve(stack.distribution.distributionArn) as unknown);

  /** Identity policies attached to a role, plus bucket policy statements naming it. */
  function grantsFor(roleLogicalId: string): PolicyStatement[] {
    const identity = Object.values(resourcesOfType(template, 'AWS::IAM::Policy'))
      .filter((p) => json(p.Properties.Roles).includes(`"${roleLogicalId}"`))
      .flatMap((p) => (p.Properties.PolicyDocument as { Statement: PolicyStatement[] }).Statement);
    const [, bucketPolicy] = only(resourcesOfType(template, 'AWS::S3::BucketPolicy'));
    const resourceBased = (
      bucketPolicy.Properties.PolicyDocument as { Statement: PolicyStatement[] }
    ).Statement.filter((s) => json(s.Principal).includes(`"${roleLogicalId}"`));
    return [...identity, ...resourceBased];
  }

  function role(roleLogicalId: string) {
    return resourcesOfType(template, 'AWS::IAM::Role')[roleLogicalId];
  }

  it('the site deployment can write, delete and list only under app/, and invalidate only this distribution', () => {
    const id = stack.getLogicalId(stack.siteDeployRole.node.defaultChild as never);
    const grants = grantsFor(id);
    const can = (action: string, resource: string, context?: Record<string, string>) =>
      isAllowed(grants, { action, resource, context });

    for (const key of ['app/index.html', 'app/404.html', 'app/assets/index-abc.js']) {
      expect(can('s3:PutObject', object(key)), key).toBe(true);
      expect(can('s3:DeleteObject', object(key)), key).toBe(true);
    }
    for (const key of [
      'posts/3hiz8afxa',
      'content/3hiz8afxa.json',
      'legacy/load-test-result.png',
      'exports/abc.zip',
      'index.html',
      'appx/index.html',
    ]) {
      expect(can('s3:PutObject', object(key)), key).toBe(false);
      expect(can('s3:DeleteObject', object(key)), key).toBe(false);
      expect(can('s3:DeleteObjectVersion', object(key)), key).toBe(false);
    }
    expect(can('s3:PutObject', 'arn:aws:s3:::some-other-bucket/app/index.html')).toBe(false);
    expect(can('s3:ListBucket', bucketArn(), { 's3:prefix': 'app/assets/' })).toBe(true);
    expect(can('s3:ListBucket', bucketArn(), { 's3:prefix': 'posts/' })).toBe(false);
    expect(can('s3:ListBucket', bucketArn(), { 's3:prefix': '' })).toBe(false);
    expect(can('s3:ListBucket', bucketArn())).toBe(false);
    expect(can('cloudfront:CreateInvalidation', distributionArn())).toBe(true);
    expect(
      can('cloudfront:CreateInvalidation', 'arn:aws:cloudfront::123456789012:distribution/OTHER'),
    ).toBe(false);
    expect(can('s3:PutBucketPolicy', bucketArn())).toBe(false);
    expect(can('logs:CreateLogGroup', '*')).toBe(false);
    // An explicit role with no AWS managed policies.
    expect(role(id)?.Properties.ManagedPolicyArns).toBeUndefined();
  });

  it('the API can touch only posts/, content/ and exports/, its own logs and its own secrets', () => {
    const id = stack.getLogicalId(stack.fn.role?.node.defaultChild as never);
    const grants = grantsFor(id);
    const can = (action: string, resource: string) => isAllowed(grants, { action, resource });
    for (const key of ['posts/abc123xyz', 'content/abc123xyz.json']) {
      for (const action of ['s3:GetObject', 's3:PutObject', 's3:DeleteObject']) {
        expect(can(action, object(key)), `${action} ${key}`).toBe(true);
      }
    }
    expect(can('s3:PutObject', object('exports/a.zip'))).toBe(true);
    expect(can('s3:GetObject', object('exports/a.zip'))).toBe(true);
    expect(can('s3:DeleteObject', object('exports/a.zip'))).toBe(false);
    for (const key of ['app/index.html', 'legacy/x.png', 'other']) {
      expect(can('s3:PutObject', object(key)), key).toBe(false);
      expect(can('s3:GetObject', object(key)), key).toBe(false);
      expect(can('s3:DeleteObject', object(key)), key).toBe(false);
    }
    // s3:ListBucket only for exact-key listings under its own prefixes (to
    // tell a missing key from a forbidden one). No version access.
    const list = (prefix?: string, resource = bucketArn()) =>
      isAllowed(grants, {
        action: 's3:ListBucket',
        resource,
        ...(prefix === undefined ? {} : { context: { 's3:prefix': prefix } }),
      });
    for (const prefix of ['posts/abc123xyz', 'content/abc123xyz.json', 'exports/a.zip', 'posts/']) {
      expect(list(prefix), prefix).toBe(true);
    }
    for (const prefix of ['', 'app/', 'app/index.html', 'legacy/', 'post', 'users/', 'p']) {
      expect(list(prefix), prefix).toBe(false);
    }
    // A request without a prefix (a GET's implicit check, or a full listing) is not covered.
    expect(list()).toBe(false);
    expect(list('posts/x', 'arn:aws:s3:::some-other-bucket')).toBe(false);
    for (const action of [
      's3:ListBucketVersions',
      's3:GetObjectVersion',
      's3:DeleteObjectVersion',
    ]) {
      expect(can(action, bucketArn()), action).toBe(false);
      expect(can(action, object('posts/abc123xyz')), action).toBe(false);
    }
    const logGroupArn = resolve(stack.resolve(stack.logGroup.logGroupArn) as unknown);
    expect(can('logs:PutLogEvents', `${logGroupArn}:log-stream:x`)).toBe(true);
    expect(can('logs:PutLogEvents', 'arn:aws:logs:us-east-1:123456789012:log-group:other:*')).toBe(
      false,
    );
    expect(can('logs:CreateLogGroup', '*')).toBe(false);
    const secrets = Object.keys(resourcesOfType(template, 'AWS::SecretsManager::Secret'));
    expect(secrets).toHaveLength(7);
    for (const secretId of secrets) {
      expect(can('secretsmanager:GetSecretValue', `{${secretId}}`), secretId).toBe(
        /^(OriginSecret|StateSecret)/.test(secretId),
      );
    }
    expect(
      can(
        'secretsmanager:GetSecretValue',
        'arn:aws:secretsmanager:us-east-1:123456789012:secret:other',
      ),
    ).toBe(false);
    expect(role(id)?.Properties.ManagedPolicyArns).toBeUndefined();
  });

  it('the health fixture writer can put exactly posts/healthchk, nothing else', () => {
    const id = stack.getLogicalId(stack.healthFixtureRole.node.defaultChild as never);
    const grants = grantsFor(id);
    const can = (action: string, resource: string) => isAllowed(grants, { action, resource });
    expect(can('s3:PutObject', object('posts/healthchk'))).toBe(true);
    // It cannot remove the page, not even its own.
    expect(can('s3:DeleteObject', object('posts/healthchk'))).toBe(false);
    for (const key of [
      'posts/healthchk2',
      'posts/abc123xyz',
      'posts/',
      'content/healthchk.json',
      'app/index.html',
      'exports/a.zip',
    ]) {
      for (const action of ['s3:PutObject', 's3:DeleteObject', 's3:GetObject']) {
        expect(can(action, object(key)), `${action} ${key}`).toBe(false);
      }
    }
    expect(can('s3:DeleteObjectVersion', object('posts/healthchk'))).toBe(false);
    expect(can('s3:PutObject', 'arn:aws:s3:::other-bucket/posts/healthchk')).toBe(false);
    expect(can('s3:ListBucket', bucketArn())).toBe(false);
    expect(can('dynamodb:GetItem', '*')).toBe(false);
    expect(can('logs:CreateLogGroup', '*')).toBe(false);
    expect(can('logs:PutLogEvents', 'arn:aws:logs:us-east-1:123456789012:log-group:other:*')).toBe(
      false,
    );
    expect(role(id)?.Properties.ManagedPolicyArns).toBeUndefined();
  });

  it('attaches no AWS managed policies to any role this stack defines for its own code', () => {
    const roles = resourcesOfType(template, 'AWS::IAM::Role');
    for (const construct of [stack.fn.role, stack.siteDeployRole, stack.healthFixtureRole]) {
      const id = stack.getLogicalId(construct?.node.defaultChild as never);
      expect(roles[id], id).toBeDefined();
      expect(roles[id]?.Properties.ManagedPolicyArns, id).toBeUndefined();
    }
  });
});

describe('health fixture', () => {
  /** A custom resource property as the provider receives it: tokens filled in. */
  function resolved(value: unknown): string {
    if (typeof value === 'string') return value;
    const node = value as { Ref?: string; 'Fn::Join'?: [string, unknown[]] };
    if (node.Ref !== undefined) return 'site-bucket';
    if (node['Fn::Join']) return node['Fn::Join'][1].map(resolved).join(node['Fn::Join'][0]);
    throw new Error(`Unexpected token in a custom resource property: ${json(value)}`);
  }

  interface SdkCall {
    service: string;
    action: string;
    parameters: { Bucket: string; Key: string; Body?: string; ContentType?: string };
    physicalResourceId?: { id: string };
  }

  interface FixtureProps {
    Create?: SdkCall;
    Update?: SdkCall;
    Delete?: SdkCall;
  }

  function fixtureProps(t: Template): FixtureProps {
    const [, resource] = only(resourcesOfType(t, 'Custom::AWS'));
    const call = (value: unknown) =>
      value === undefined ? undefined : (JSON.parse(resolved(value)) as SdkCall);
    return {
      Create: call(resource.Properties.Create),
      Update: call(resource.Properties.Update),
      Delete: call(resource.Properties.Delete),
    };
  }

  /**
   * What CloudFormation does with a custom resource, as far as it matters
   * here: it runs Create, later Update with the new properties, and when an
   * update comes back with a different physical id it treats the update as a
   * replacement and afterwards deletes the old resource (Delete, with the
   * old properties). The calls run against a fake S3 bucket.
   */
  function cloudFormation(s3: FakeS3) {
    const run = async (call: SdkCall | undefined): Promise<string | undefined> => {
      if (!call) return undefined;
      expect(call.service).toBe('S3');
      if (call.action === 'putObject') await s3.client.send(new PutObjectCommand(call.parameters));
      else if (call.action === 'deleteObject') {
        await s3.client.send(new DeleteObjectCommand(call.parameters));
      } else throw new Error(`Unexpected action ${call.action}`);
      return call.physicalResourceId?.id;
    };
    let physicalId: string | undefined;
    return {
      create: async (props: FixtureProps) => {
        physicalId = (await run(props.Create)) ?? 'generated-id';
      },
      update: async (before: FixtureProps, after: FixtureProps) => {
        const next = (await run(after.Update)) ?? physicalId;
        if (next !== physicalId) await run(before.Delete);
        physicalId = next;
      },
    };
  }

  const page = (s3: FakeS3) =>
    new TextDecoder().decode(s3.objects.get('posts/healthchk')?.body ?? new Uint8Array());

  it('writes the fixture page to posts/healthchk at deploy time, like a published post', () => {
    const { Create, Update, Delete } = fixtureProps(template);
    expect(Create).toMatchObject({
      service: 'S3',
      action: 'putObject',
      parameters: {
        Bucket: 'site-bucket',
        Key: 'posts/healthchk',
        ContentType: 'text/html; charset=utf-8',
        CacheControl: 'public, max-age=0, must-revalidate, s-maxage=31536000',
      },
    });
    expect(Create?.parameters.Body).toContain('longtweet-health-fixture');
    expect(Create?.parameters.Body).toContain('noindex');
    expect(Update).toEqual(Create);
    // Nothing this resource does can remove the page.
    expect(Delete).toBeUndefined();
  });

  it('keeps one physical id whatever the page says', () => {
    const renamed = synth({ ...stageConfig('staging'), siteName: 'Another Name' }).template;
    const before = fixtureProps(template);
    const after = fixtureProps(renamed);
    expect(after.Update?.parameters.Body).not.toBe(before.Update?.parameters.Body);
    for (const call of [before.Create, before.Update, after.Create, after.Update]) {
      expect(call?.physicalResourceId).toEqual({ id: 'longtweet-health-fixture-page' });
    }
  });

  it('an update that changes the page leaves the new page in the bucket', async () => {
    const before = fixtureProps(template);
    const after = fixtureProps(
      synth({ ...stageConfig('staging'), siteName: 'Another Name' }).template,
    );
    const s3 = fakeS3('site-bucket');
    const stackUpdates = cloudFormation(s3);
    await stackUpdates.create(before);
    expect(page(s3)).toContain('Long Tweet');
    await stackUpdates.update(before, after);
    expect(s3.objects.has('posts/healthchk')).toBe(true);
    expect(page(s3)).toBe(after.Update?.parameters.Body);
    expect(page(s3)).toContain('Another Name');
    // And back again.
    await stackUpdates.update(after, before);
    expect(page(s3)).toBe(before.Update?.parameters.Body);
  });

  it('(the same update with an id derived from the page, and a delete call, loses the page)', async () => {
    // The design this replaced, to show the test above would catch it.
    const withDerivedId = (props: FixtureProps, id: string): FixtureProps => ({
      Create: props.Create && { ...props.Create, physicalResourceId: { id } },
      Update: props.Update && { ...props.Update, physicalResourceId: { id } },
      Delete: {
        service: 'S3',
        action: 'deleteObject',
        parameters: { Bucket: 'site-bucket', Key: 'posts/healthchk' },
      },
    });
    const before = withDerivedId(fixtureProps(template), 'healthchk-1111');
    const after = withDerivedId(
      fixtureProps(synth({ ...stageConfig('staging'), siteName: 'Another Name' }).template),
      'healthchk-2222',
    );
    const s3 = fakeS3('site-bucket');
    const stackUpdates = cloudFormation(s3);
    await stackUpdates.create(before);
    await stackUpdates.update(before, after);
    expect(s3.objects.has('posts/healthchk')).toBe(false);
  });

  it('runs the custom resource as the one-key fixture role, with its own log group', () => {
    const roleId = stack.getLogicalId(stack.healthFixtureRole.node.defaultChild as never);
    const providers = Object.values(resourcesOfType(template, 'AWS::Lambda::Function')).filter(
      (fn) => json(fn.Properties.Role).includes(`"${roleId}"`),
    );
    expect(providers).toHaveLength(1);
    expect(json(providers[0]?.Properties.LoggingConfig)).toContain('HealthFixtureLogs');
  });
});

describe('deletion sweeper', () => {
  it('runs the API function every 15 minutes to finish pending deletions', () => {
    const fnId = stack.getLogicalId(stack.fn.node.defaultChild as never);
    const rule = Object.values(resourcesOfType(template, 'AWS::Events::Rule')).find(
      (resource) => resource.Properties.ScheduleExpression === 'rate(15 minutes)',
    );
    if (!rule) throw new Error('Missing deletion sweeper rule');
    expect(rule.Properties.ScheduleExpression).toBe('rate(15 minutes)');
    expect(rule.Properties.State).toBe('ENABLED');
    const targets = rule.Properties.Targets as Array<Record<string, unknown>>;
    expect(targets).toHaveLength(1);
    expect(json(targets[0]?.Arn)).toContain(`"${fnId}"`);
    expect(targets[0]?.Input).toBeUndefined();
    template.hasResourceProperties('AWS::Lambda::Permission', {
      Action: 'lambda:InvokeFunction',
      Principal: 'events.amazonaws.com',
      FunctionName: Match.objectLike({ 'Fn::GetAtt': [fnId, 'Arn'] }),
    });
  });
});

describe('DynamoDB table', () => {
  it('is on-demand with point-in-time recovery, TTL, deletion protection and retention', () => {
    template.hasResource('AWS::DynamoDB::Table', {
      DeletionPolicy: 'Retain',
      Properties: Match.objectLike({
        BillingMode: 'PAY_PER_REQUEST',
        KeySchema: [
          { AttributeName: 'pk', KeyType: 'HASH' },
          { AttributeName: 'sk', KeyType: 'RANGE' },
        ],
        PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
        TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: true },
        DeletionProtectionEnabled: true,
      }),
    });
  });
});

describe('API Lambda', () => {
  it('runs Node 24 on arm64 with JSON-friendly logs kept 30 days', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      Runtime: 'nodejs24.x',
      Architectures: ['arm64'],
      Handler: 'index.handler',
      LoggingConfig: Match.objectLike({ LogGroup: Match.anyValue() }),
      Environment: {
        Variables: Match.objectLike({
          STAGE: 'staging',
          SSM_PREFIX: '/longtweet/staging',
          TABLE_NAME: Match.anyValue(),
          BUCKET_NAME: Match.anyValue(),
        }),
      },
    });
    template.hasResourceProperties('AWS::Logs::LogGroup', { RetentionInDays: 30 });
  });

  function functionStatements(): Statement[] {
    const roleId = stack.getLogicalId(stack.fn.role?.node.defaultChild as never);
    const policies = Object.values(resourcesOfType(template, 'AWS::IAM::Policy')).filter((policy) =>
      json(policy.Properties.Roles).includes(roleId),
    );
    return policies.flatMap(
      (p) => (p.Properties.PolicyDocument as { Statement: Statement[] }).Statement,
    );
  }

  it('has least-privilege IAM: this table, posts/ and content/ objects, stage parameters, one invalidation', () => {
    const statements = functionStatements();
    const actions = statements
      .flatMap((s) => (Array.isArray(s.Action) ? s.Action : [s.Action]))
      .sort();
    expect(actions).toEqual(
      [
        'cloudfront:CreateInvalidation',
        'dynamodb:ConditionCheckItem',
        'dynamodb:DeleteItem',
        'dynamodb:GetItem',
        'dynamodb:PutItem',
        'dynamodb:Query',
        'dynamodb:UpdateItem',
        's3:DeleteObject',
        's3:GetObject',
        's3:PutObject',
        's3:ListBucket',
        'logs:CreateLogStream',
        'logs:PutLogEvents',
        's3:GetObject',
        's3:PutObject',
        'secretsmanager:GetSecretValue',
        'ssm:GetParameters',
      ].sort(),
    );
    for (const statement of statements) {
      expect(statement.Effect).toBe('Allow');
      expect(statement.Resource).not.toBe('*');
      expect(json(statement.Resource)).not.toMatch(/"\*"/);
    }
    const byAction = (action: string) =>
      statements.find((s) => (Array.isArray(s.Action) ? s.Action : [s.Action]).includes(action));
    expect(json(byAction('dynamodb:Query')?.Resource)).toContain(
      stack.getLogicalId(stack.table.node.defaultChild as never),
    );
    // Sessions are created in a transaction with a condition check: without
    // ConditionCheckItem on this table, every sign-in fails on AWS.
    expect(byAction('dynamodb:ConditionCheckItem')?.Resource).toEqual(
      byAction('dynamodb:Query')?.Resource,
    );
    expect(statements.find((s) => s.Sid === 'TellMissingFromForbidden')?.Condition).toEqual({
      StringLike: { 's3:prefix': ['posts/*', 'content/*', 'exports/*'] },
    });
    const s3Resources = json(statements.find((s) => s.Sid === 'PostObjects')?.Resource);
    expect(s3Resources).toContain('/posts/*');
    expect(s3Resources).toContain('/content/*');
    expect(s3Resources).not.toContain('/app/');
    expect(s3Resources).not.toContain('/legacy/');
    expect(json(byAction('ssm:GetParameters')?.Resource)).toContain(
      'parameter/longtweet/staging/*',
    );
    const invalidate = json(byAction('cloudfront:CreateInvalidation')?.Resource);
    expect(invalidate).toContain('distribution/');
    expect(invalidate).toContain(stack.getLogicalId(stack.distribution.node.defaultChild as never));
    // No broad grants such as dynamodb:* or s3:*.
    expect(actions.some((a) => a.endsWith(':*'))).toBe(false);
  });

  it('is reached through an HTTP API with stage throttling', () => {
    template.hasResourceProperties('AWS::ApiGatewayV2::Api', { ProtocolType: 'HTTP' });
    template.hasResourceProperties('AWS::ApiGatewayV2::Stage', {
      StageName: '$default',
      DefaultRouteSettings: { ThrottlingRateLimit: 50, ThrottlingBurstLimit: 100 },
    });
    template.hasResourceProperties('AWS::ApiGatewayV2::Integration', {
      IntegrationType: 'AWS_PROXY',
      PayloadFormatVersion: '2.0',
    });
  });
});

describe('CloudFront', () => {
  function distribution(): Record<string, unknown> {
    const [, resource] = only(resourcesOfType(template, 'AWS::CloudFront::Distribution'));
    return resource.Properties.DistributionConfig as Record<string, unknown>;
  }

  it('reads S3 through Origin Access Control, not a public website endpoint', () => {
    template.hasResourceProperties('AWS::CloudFront::OriginAccessControl', {
      OriginAccessControlConfig: Match.objectLike({
        OriginAccessControlOriginType: 's3',
        SigningBehavior: 'always',
        SigningProtocol: 'sigv4',
      }),
    });
    const origins = distribution().Origins as Array<Record<string, unknown>>;
    const s3Origin = origins.find((o) => o.S3OriginConfig);
    expect(s3Origin?.OriginAccessControlId).toBeDefined();
    expect(s3Origin?.S3OriginConfig).toEqual({ OriginAccessIdentity: '' });
    expect(json(s3Origin?.DomainName)).toContain('RegionalDomainName');
  });

  it('runs the routing functions on the default behavior', () => {
    const behavior = distribution().DefaultCacheBehavior as Record<string, unknown>;
    expect(behavior.ViewerProtocolPolicy).toBe('redirect-to-https');
    const associations = behavior.FunctionAssociations as Array<{ EventType: string }>;
    expect(associations.map((a) => a.EventType).sort()).toEqual([
      'viewer-request',
      'viewer-response',
    ]);
    const functions = Object.values(resourcesOfType(template, 'AWS::CloudFront::Function'));
    expect(functions).toHaveLength(2);
    for (const fn of functions) {
      expect((fn.Properties.FunctionConfig as { Runtime: string }).Runtime).toBe(
        'cloudfront-js-2.0',
      );
      const code = String(fn.Properties.FunctionCode);
      expect(code).toContain('function routeRequest(uri)');
      expect(code).toContain('function handler(event)');
      expect(code).not.toMatch(/^\s*(export|import)\s/m);
      // CloudFront Functions allow 10 KB of code.
      expect(new TextEncoder().encode(code).length).toBeLessThan(10_240);
    }
    const codes = functions.map((fn) => String(fn.Properties.FunctionCode));
    // The viewer-request function answers unknown and internal paths itself,
    // so S3 is never asked for app/404.html, content/ or exports/ directly.
    const request = codes.find((code) => code.includes('NOT_FOUND_HTML'));
    expect(request).toContain('statusCode: 404');
    expect(request).toContain('noindex');
    // The viewer-response function only adds X-Robots-Tag; it never rewrites a status.
    const response = codes.find((code) => !code.includes('NOT_FOUND_HTML'));
    expect(response).toContain('x-robots-tag');
    expect(response).not.toMatch(/statusCode|status:/);
  });

  it('disables caching on the APIs and admin HTML and forwards cookies only to the owner API', () => {
    const behaviors = distribution().CacheBehaviors as Array<Record<string, unknown>>;
    const origins = distribution().Origins as Array<Record<string, unknown>>;
    const expected = [
      '/admin',
      '/admin/*',
      '/api/admin/*',
      '/api/admin-auth/*',
      '/api/config',
      '/api/health',
      '/api/*',
    ];
    expect(behaviors.map((behavior) => behavior.PathPattern)).toEqual(expected);
    const requestPolicies = resourcesOfType(template, 'AWS::CloudFront::OriginRequestPolicy');
    for (const behavior of behaviors) {
      expect(behavior.CachePolicyId).toBe(CachePolicy.CACHING_DISABLED.cachePolicyId);
      if (!String(behavior.PathPattern).startsWith('/api/')) {
        expect(behavior.AllowedMethods).toEqual(['GET', 'HEAD']);
        expect(behavior.FunctionAssociations).toHaveLength(2);
        expect(behavior.OriginRequestPolicyId).toBeUndefined();
        continue;
      }
      expect(behavior.AllowedMethods).toEqual([
        'GET',
        'HEAD',
        'OPTIONS',
        'PUT',
        'PATCH',
        'POST',
        'DELETE',
      ]);
      expect(behavior.ViewerProtocolPolicy).toBe('https-only');
      const target = origins.find((origin) => origin.Id === behavior.TargetOriginId);
      expect(json(target?.DomainName)).toContain('execute-api');
      expect(target?.CustomOriginConfig).toMatchObject({ OriginProtocolPolicy: 'https-only' });
      const { Ref } = behavior.OriginRequestPolicyId as { Ref: string };
      const request = requestPolicies[Ref]?.Properties.OriginRequestPolicyConfig;
      if (['/api/config', '/api/health', '/api/*'].includes(String(behavior.PathPattern))) {
        if (behavior.PathPattern === '/api/*')
          expect(behavior.FunctionAssociations).toHaveLength(1);
        else expect(behavior.FunctionAssociations).toBeUndefined();
        expect(request).toMatchObject({
          HeadersConfig: {
            HeaderBehavior: 'allExcept',
            Headers: ['Host', 'CloudFront-Viewer-Address'],
          },
          CookiesConfig: { CookieBehavior: 'none' },
        });
      } else {
        expect(request).toMatchObject({
          HeadersConfig: { HeaderBehavior: 'whitelist' },
          CookiesConfig: { CookieBehavior: 'whitelist', Cookies: [ADMIN_SESSION_COOKIE] },
        });
        expect(
          (request as { HeadersConfig: { Headers: string[] } }).HeadersConfig.Headers,
        ).toContain('CloudFront-Viewer-Address');
      }
    }
    expect((distribution().DefaultCacheBehavior as Record<string, unknown>).CachePolicyId).toBe(
      CachePolicy.CACHING_OPTIMIZED.cachePolicyId,
    );
  });

  it('proves CloudFront to the API with a secret header from Secrets Manager', () => {
    const behaviors = distribution().CacheBehaviors as Array<Record<string, unknown>>;
    const origins = distribution().Origins as Array<Record<string, unknown>>;
    const api = behaviors.find((behavior) => behavior.PathPattern === '/api/*');
    const apiOrigin = origins.find((o) => o.Id === api?.TargetOriginId);
    const header = (
      apiOrigin?.OriginCustomHeaders as Array<{ HeaderName: string; HeaderValue: unknown }>
    ).find((h) => h.HeaderName === 'x-origin-verify');
    // A CloudFormation dynamic reference: the value never appears in the template.
    expect(json(header?.HeaderValue)).toContain('{{resolve:secretsmanager:');
    const secretId = logicalIdOf(template, 'AWS::SecretsManager::Secret', 'OriginSecret');
    const secret = resourcesOfType(template, 'AWS::SecretsManager::Secret')[secretId];
    expect(json(header?.HeaderValue)).toContain(secretId);
    expect(secret?.Properties.GenerateSecretString).toMatchObject({ PasswordLength: 48 });
    template.hasResourceProperties('AWS::Lambda::Function', {
      Environment: { Variables: Match.objectLike({ ORIGIN_SECRET_ARN: { Ref: secretId } }) },
    });
  });

  it('uses stage names for the owner secrets and tags every secret', () => {
    const secrets = Object.values(resourcesOfType(template, 'AWS::SecretsManager::Secret'));
    expect(secrets).toHaveLength(7);
    for (const secret of secrets) {
      if (String(secret.Properties.Description).includes('owner passkey')) {
        expect(secret.Properties.Name).toBe('LongTweet-staging-admin-enrollment');
        expect(secret.Properties.GenerateSecretString).toMatchObject({ PasswordLength: 48 });
      } else if (secret.Properties.Name !== undefined) {
        expect(secret.Properties.Name).toMatch(
          /^LongTweet-staging-owner-(database|admin-db|ingest-db|migration-db)$/,
        );
      }
      expect(secret.Properties.Tags).toContainEqual({ Key: 'longtweet:stage', Value: 'staging' });
    }
    const production = synth(stageConfig('production')).template;
    for (const secret of Object.values(
      resourcesOfType(production, 'AWS::SecretsManager::Secret'),
    )) {
      expect(secret.Properties.Tags).toContainEqual({
        Key: 'longtweet:stage',
        Value: 'production',
      });
    }
    // Every other taggable resource too, for example the bucket and the table.
    for (const type of ['AWS::S3::Bucket', 'AWS::DynamoDB::Table', 'AWS::Lambda::Function']) {
      for (const resource of Object.values(resourcesOfType(template, type))) {
        expect(resource.Properties.Tags, type).toContainEqual({
          Key: 'longtweet:stage',
          Value: 'staging',
        });
      }
    }
  });

  it('gives the API a separate secret for sealing sign-in state, kept out of the template', () => {
    const stateId = logicalIdOf(template, 'AWS::SecretsManager::Secret', 'StateSecret');
    const secret = resourcesOfType(template, 'AWS::SecretsManager::Secret')[stateId];
    expect(secret?.Properties.GenerateSecretString).toMatchObject({ PasswordLength: 64 });
    expect(secret?.DeletionPolicy).toBe('Retain');
    template.hasResourceProperties('AWS::Lambda::Function', {
      Environment: { Variables: Match.objectLike({ STATE_SECRET_ARN: { Ref: stateId } }) },
    });
    const body = json(template.toJSON());
    const dynamicReferences = body.split('resolve:secretsmanager:').slice(1);
    expect(dynamicReferences).toHaveLength(2);
    expect(dynamicReferences.every((ref) => !ref.slice(0, 160).includes(stateId))).toBe(true);
  });

  it('disables error caching and still maps missing S3 objects to a 404', () => {
    const errors = distribution().CustomErrorResponses as Array<Record<string, unknown>>;
    expect(errors.find(({ ErrorCode }) => ErrorCode === 403)).toEqual({
      ErrorCode: 403,
      ResponseCode: 404,
      ResponsePagePath: '/app/404.html',
      ErrorCachingMinTTL: 0,
    });
    expect(errors.map(({ ErrorCode }) => ErrorCode)).toContain(503);
    expect(errors.every(({ ErrorCachingMinTTL }) => ErrorCachingMinTTL === 0)).toBe(true);
  });

  it('has no access logging, modern TLS and HTTP/3', () => {
    const config = distribution();
    expect(config.Logging).toBeUndefined();
    expect(config.HttpVersion).toBe('http2and3');
    expect(config.IPV6Enabled).toBe(true);
    expect(config.PriceClass).toBe('PriceClass_100');
  });

  it('sends security headers on every response', () => {
    template.hasResourceProperties('AWS::CloudFront::ResponseHeadersPolicy', {
      ResponseHeadersPolicyConfig: Match.objectLike({
        SecurityHeadersConfig: Match.objectLike({
          StrictTransportSecurity: Match.objectLike({
            AccessControlMaxAgeSec: 63072000,
            Override: true,
          }),
          ContentTypeOptions: { Override: true },
          FrameOptions: { FrameOption: 'DENY', Override: true },
          ReferrerPolicy: { ReferrerPolicy: 'no-referrer', Override: true },
        }),
      }),
    });
    const behavior = distribution().DefaultCacheBehavior as Record<string, unknown>;
    const api = (distribution().CacheBehaviors as Array<Record<string, unknown>>).find(
      (item) => item.PathPattern === '/api/*',
    );
    expect(behavior.ResponseHeadersPolicyId).toBeDefined();
    expect(api?.ResponseHeadersPolicyId).toEqual(behavior.ResponseHeadersPolicyId);
  });
});

describe('outputs and runtime parameter', () => {
  it('prints the site URL and writes the runtime parameter', () => {
    template.hasOutput('SiteUrl', {});
    for (const name of ['DistributionId', 'BucketName', 'TableName', 'FunctionName', 'ApiId']) {
      template.hasOutput(name, {});
    }
    template.hasResourceProperties('AWS::SSM::Parameter', {
      Name: '/longtweet/staging/runtime',
      Type: 'String',
    });
  });

  it('exposes the resources and calls the monitoring hook last', () => {
    expect(monitoringCalledWith).toBe(stack);
    expect(stack.fn).toBeDefined();
    expect(stack.api).toBeDefined();
    expect(stack.table).toBeDefined();
    expect(stack.bucket).toBeDefined();
    expect(stack.distribution).toBeDefined();
  });
});

describe('stages', () => {
  it('builds staging and production from the same code with different names and settings', () => {
    const production = synth(stageConfig('production'));
    expect(production.stack.stackName).toBe('LongTweet-production');
    expect(stack.stackName).toBe('LongTweet-staging');
    expect(production.stack.region).toBe('us-east-1');
    const config = production.template.findResources('AWS::CloudFront::Distribution');
    expect(json(config)).toContain('PriceClass_All');
    production.template.hasResource('AWS::DynamoDB::Table', { DeletionPolicy: 'Retain' });
  });

  it('protects only production with termination protection', () => {
    expect(synth(stageConfig('production')).stack.terminationProtection).toBe(true);
    expect(stack.terminationProtection).toBe(false);
  });

  it('lets a throwaway stage opt into destroy, but never production', () => {
    const throwaway = synth(stageConfig('dev-test', { destroyOnRemoval: true }));
    throwaway.template.hasResource('AWS::S3::Bucket', { DeletionPolicy: 'Delete' });
    throwaway.template.hasResource('AWS::DynamoDB::Table', { DeletionPolicy: 'Delete' });
    throwaway.template.hasResourceProperties('Custom::S3AutoDeleteObjects', Match.anyValue());
    expect(() => stageConfig('production', { destroyOnRemoval: true })).toThrow(/always retained/);
  });

  it('adds the custom domain and DNS records when configured', () => {
    const base = stageConfig('staging');
    const withDomain = synth({
      ...base,
      domain: {
        name: 'staging.example.com',
        certificateArn: 'arn:aws:acm:us-east-1:123456789012:certificate/abc',
        hostedZone: { id: 'Z123', name: 'example.com' },
      },
    });
    const [, resource] = only(
      resourcesOfType(withDomain.template, 'AWS::CloudFront::Distribution'),
    );
    const config = resource.Properties.DistributionConfig as Record<string, unknown>;
    expect(config.Aliases).toEqual(['staging.example.com']);
    expect(config.ViewerCertificate).toMatchObject({
      AcmCertificateArn: 'arn:aws:acm:us-east-1:123456789012:certificate/abc',
      SslSupportMethod: 'sni-only',
    });
    withDomain.template.resourceCountIs('AWS::Route53::RecordSet', 2);
    withDomain.template.hasOutput('SiteUrl', { Value: 'https://staging.example.com' });
  });

  it('rejects bad stage names', () => {
    expect(() => stageConfig('Prod')).toThrow();
    expect(() => stageConfig('a')).toThrow();
    expect(() => stageConfig('has_underscore')).toThrow();
  });
});

describe('owner database isolation', () => {
  it('uses an encrypted scale-to-zero cluster, durable queues and separate Lambdas outside the VPC', () => {
    template.hasResourceProperties('AWS::RDS::DBCluster', {
      DBClusterIdentifier: 'longtweet-staging-owner',
      Engine: 'aurora-postgresql',
      EnableHttpEndpoint: true,
      ServerlessV2ScalingConfiguration: {
        MinCapacity: 0,
        MaxCapacity: 2,
        SecondsUntilAutoPause: 300,
      },
      BackupRetentionPeriod: 7,
      StorageEncrypted: true,
      Tags: Match.arrayWith([{ Key: 'longtweet:stage', Value: 'staging' }]),
    });
    template.hasResourceProperties('AWS::RDS::DBInstance', {
      DBInstanceClass: 'db.serverless',
      PubliclyAccessible: false,
    });
    template.resourceCountIs('AWS::EC2::NatGateway', 0);
    template.resourceCountIs('AWS::EC2::InternetGateway', 0);
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      StreamSpecification: { StreamViewType: 'NEW_AND_OLD_IMAGES' },
    });
    template.hasResourceProperties('AWS::SQS::Queue', {
      QueueName: 'LongTweet-staging-owner-ingest',
      MessageRetentionPeriod: 1_209_600,
      VisibilityTimeout: 180,
      RedrivePolicy: { deadLetterTargetArn: Match.anyValue(), maxReceiveCount: 1000 },
    });
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      TableName: 'LongTweet-staging-owner-relay-fallback',
      BillingMode: 'PAY_PER_REQUEST',
      TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: true },
    });
    template.hasResourceProperties('AWS::Events::Rule', {
      Name: 'LongTweet-staging-owner-relay-replay',
      ScheduleExpression: 'rate(5 minutes)',
      Targets: Match.arrayWith([Match.objectLike({ Input: '{"replay":true}' })]),
    });
    template.hasResourceProperties('AWS::Lambda::EventSourceMapping', {
      StartingPosition: 'TRIM_HORIZON',
      BisectBatchOnFunctionError: true,
      MaximumRetryAttempts: 10,
      MaximumRecordAgeInSeconds: 43_200,
      Tags: Match.absent(),
      DestinationConfig: { OnFailure: { Destination: Match.anyValue() } },
    });
    template.hasResourceProperties('AWS::Lambda::EventSourceMapping', {
      BatchSize: 100,
      FunctionResponseTypes: ['ReportBatchItemFailures'],
    });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'LongTweet-staging-owner-ingest-dead-letter',
      MetricName: 'ApproximateNumberOfMessagesVisible',
    });
    const owner = Object.values(resourcesOfType(template, 'AWS::Lambda::Function')).filter((fn) =>
      String(fn.Properties.FunctionName).includes('LongTweet-staging-Owner'),
    );
    expect(owner).toHaveLength(5);
    expect(owner.every((fn) => fn.Properties.VpcConfig === undefined)).toBe(true);

    const production = synth(stageConfig('production')).template;
    production.hasResource('AWS::RDS::DBCluster', {
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Snapshot',
      Properties: { DeletionProtection: true, BackupRetentionPeriod: 14, StorageEncrypted: true },
    });
    production.hasResource('AWS::RDS::DBInstance', {
      DeletionPolicy: 'Retain',
      Properties: { DBInstanceClass: 'db.serverless' },
    });
    template.hasResource('AWS::RDS::DBCluster', {
      DeletionPolicy: 'Delete',
      UpdateReplacePolicy: 'Delete',
      Properties: { DBClusterIdentifier: 'longtweet-staging-owner' },
    });
    for (const suffix of ['database', 'admin-db', 'ingest-db', 'migration-db']) {
      template.hasResource('AWS::SecretsManager::Secret', {
        DeletionPolicy: 'Delete',
        Properties: { Name: `LongTweet-staging-owner-${suffix}` },
      });
      production.hasResource('AWS::SecretsManager::Secret', {
        DeletionPolicy: 'Retain',
        Properties: { Name: `LongTweet-production-owner-${suffix}` },
      });
    }
  });

  it('keeps CloudFront and the default publish route independent of owner resources', () => {
    const { Resources: resources } = template.toJSON() as {
      Resources: Record<
        string,
        { Type: string; Properties: Record<string, unknown>; DependsOn?: string[] | string }
      >;
    };
    const queueId = stack.getLogicalId(stack.ownerDb.queue.node.defaultChild as never);
    const clusterId = stack.getLogicalId(stack.ownerDb.cluster.node.defaultChild as never);
    const publicId = stack.getLogicalId(stack.fn.node.defaultChild as never);
    const ownerId = stack.getLogicalId(stack.admin.node.defaultChild as never);
    const cdnId = stack.getLogicalId(stack.distribution.node.defaultChild as never);
    const secretIds = Object.entries(resources)
      .filter(
        ([, item]) =>
          item.Type === 'AWS::SecretsManager::Secret' &&
          String(item.Properties.Name).startsWith('LongTweet-staging-owner-'),
      )
      .map(([id]) => id);
    expect(secretIds).toHaveLength(4);
    const fallbackId = Object.entries(resources).find(
      ([, item]) =>
        item.Type === 'AWS::DynamoDB::Table' &&
        item.Properties.TableName === 'LongTweet-staging-owner-relay-fallback',
    )?.[0];
    if (!fallbackId) throw new Error('Missing relay fallback table');
    const routes = Object.entries(resources).filter(
      ([, item]) => item.Type === 'AWS::ApiGatewayV2::Route',
    );
    const defaultRoute = routes.find(([, item]) => item.Properties.RouteKey === '$default')?.[0];
    if (!defaultRoute) throw new Error('Missing public API route');

    function references(value: unknown): string[] {
      if (Array.isArray(value)) return value.flatMap(references);
      if (!value || typeof value !== 'object') return [];
      const record = value as Record<string, unknown>;
      if (typeof record.Ref === 'string') return [record.Ref];
      if (Array.isArray(record['Fn::GetAtt'])) return [String(record['Fn::GetAtt'][0])];
      return Object.values(record).flatMap(references);
    }
    const seen = new Set<string>();
    function visit(id: string) {
      if (seen.has(id)) return;
      seen.add(id);
      const resource = resources[id];
      if (!resource) return;
      const explicit = Array.isArray(resource.DependsOn)
        ? resource.DependsOn
        : [resource.DependsOn];
      for (const next of [...references(resource.Properties), ...explicit]) {
        if (next && resources[next]) visit(next);
      }
    }
    for (const id of [cdnId, publicId, defaultRoute]) visit(id);
    for (const id of [clusterId, queueId, ownerId, fallbackId, ...secretIds])
      expect(seen).not.toContain(id);
    expect(json(resources[publicId]?.Properties)).not.toMatch(/OWNER_(CLUSTER|SECRET)_ARN/);
    expect(routes.map(([, resource]) => resource.Properties.RouteKey)).toEqual(
      expect.arrayContaining(['ANY /api/admin/{proxy+}', 'ANY /api/admin-auth/{proxy+}']),
    );
  });
});

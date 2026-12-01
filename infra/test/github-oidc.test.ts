import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { App } from 'aws-cdk-lib';
import { Annotations, Match, Template } from 'aws-cdk-lib/assertions';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEPLOY_REGION, stackName, stageConfig } from '../config';
import {
  applyDeployGuardrails,
  cfnExecutionPolicyName,
  deployAccessSynthesizer,
  GitHubOidcStack,
  type GitHubOidcStackProps,
  MANAGED_POLICY_MAX_CHARS,
  permissionsBoundaryName,
  pinsFromStackResources,
  type StageAccess,
  type StagePins,
  STAGE_TAG_KEY,
} from '../lib/github-oidc-stack';
import { LongTweetStack } from '../lib/longtweet-stack';
import { monitorStack } from '../lib/monitoring';

/** The parts of synthesized IAM resources the tests read. */
interface Statement {
  Sid?: string;
  Effect: string;
  Action: string | string[];
  Resource?: string | string[];
  Principal?: unknown;
  Condition?: Record<string, Record<string, unknown>>;
}
interface RoleProps {
  RoleName: string;
  MaxSessionDuration?: number;
  ManagedPolicyArns?: unknown[];
  PermissionsBoundary?: unknown;
  AssumeRolePolicyDocument: { Statement: Statement[] };
  Policies?: { PolicyName: string; PolicyDocument: { Statement: Statement[] } }[];
}
interface ManagedPolicyProps {
  ManagedPolicyName: string;
  PolicyDocument: { Statement: Statement[] };
}
interface PolicyProps {
  Roles: unknown[];
  PolicyDocument: { Statement: Statement[] };
}

const ACCOUNT = '111111111111';
const PINS: StagePins = {
  distributionId: 'E1ABCDEFGHIJKL',
  apiId: 'a1b2c3d4e5',
  cloudFrontParts: [
    'cache-policy/11111111-2222-3333-4444-555555555555',
    'origin-access-control/E2ABCDEFGHIJKL',
    'origin-request-policy/11111111-2222-3333-4444-555555555556',
    'response-headers-policy/11111111-2222-3333-4444-555555555557',
  ],
  healthCheckIds: ['11111111-2222-3333-4444-555555555558', '11111111-2222-3333-4444-555555555559'],
};
const DOMAIN = {
  name: 'LongTweet.io.',
  certificateArn: `arn:aws:acm:us-east-1:${ACCOUNT}:certificate/11111111-2222-3333-4444-555555555555`,
  hostedZone: { id: 'Z0123456789ABCDEFGHIJ' },
};

function synth(props: Partial<GitHubOidcStackProps> = {}) {
  const app = new App();
  const stack = new GitHubOidcStack(app, 'LongTweet-GitHubOidc', {
    env: { account: ACCOUNT, region: 'us-east-1' },
    environments: ['staging'],
    ...props,
  });
  return { stack, template: Template.fromStack(stack) };
}
const synthStage = (env: string, access: StageAccess = {}) =>
  synth({ environments: [env], stages: { [env]: access } }).template;

/** Resolves Ref and Fn::Join the way CloudFormation would, for a real account. */
function resolve<T>(value: T): T {
  if (Array.isArray(value)) return value.map(resolve) as T;
  if (value && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    if ('Ref' in o) {
      const pseudo: Record<string, string> = {
        'AWS::Partition': 'aws',
        'AWS::AccountId': ACCOUNT,
        'AWS::Region': 'us-east-1',
      };
      return (pseudo[String(o.Ref)] ?? `<${String(o.Ref)}>`) as T;
    }
    if ('Fn::Join' in o) {
      const [separator, parts] = o['Fn::Join'] as [string, unknown[]];
      return (resolve(parts) as string[]).join(separator) as T;
    }
    return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, resolve(v)])) as T;
  }
  return value;
}

function propsOf<T>(template: Template, type: string): T[] {
  return (Object.values(template.findResources(type)) as { Properties: T }[]).map((r) =>
    resolve(r.Properties),
  );
}
const roles = (t: Template) => propsOf<RoleProps>(t, 'AWS::IAM::Role');
const managedPolicies = (t: Template) => propsOf<ManagedPolicyProps>(t, 'AWS::IAM::ManagedPolicy');

function role(t: Template, name: string): RoleProps {
  const found = roles(t).filter((r) => r.RoleName === name);
  expect(found, name).toHaveLength(1);
  const [first] = found;
  if (!first) throw new Error(name);
  return first;
}
function managedPolicy(t: Template, name: string): Statement[] {
  const found = managedPolicies(t).filter((p) => p.ManagedPolicyName === name);
  expect(found, name).toHaveLength(1);
  const [first] = found;
  if (!first) throw new Error(name);
  return first.PolicyDocument.Statement;
}
/** Both execution policies of a stage, as one statement list. */
const execution = (t: Template, env: string) => [
  ...managedPolicy(t, cfnExecutionPolicyName(env, 1)),
  ...managedPolicy(t, cfnExecutionPolicyName(env, 2)),
];
// Label boundary statements by their distinctive action, since IAM policy
// size is tight and the synthesized boundary omits optional statement IDs.
const boundaryLabels: Record<string, string> = {
  '*': 'StageResources',
  'cloudfront:*': 'TaggedForStage',
  'cloudfront:CreateDistribution': 'CreateTaggedForStage',
  'cloudfront:CreateCachePolicy': 'ListAndCreate',
  'cloudfront:GetOriginAccessControl': 'ReadCloudFrontParts',
  'ce:GetCostAndUsage': 'DashboardBilling',
  'ec2:*': 'OwnerDeploy',
  's3:GetObject*': 'ReadStagedCode',
  'kms:DescribeKey': 'ServiceKeys',
  'acm:DescribeCertificate': 'StageCertificate',
  'route53:ChangeResourceRecordSets': 'StageDnsRecords',
  'route53:GetHostedZone': 'StageDnsRead',
  'iam:CreateRole': 'NewRolesKeepThisBoundary',
  'iam:DeleteRolePermissionsBoundary': 'NoBoundaryRemoval',
  'iam:AttachRolePolicy': 'OnlyStagePoliciesAttached',
  'iam:CreatePolicyVersion': 'NoGuardrailChanges',
  'iam:*': 'NoDeployAccessChanges',
  'iam:CreateUser': 'NoLongLivedCredentials',
  'cloudfront:GetDistribution': 'OriginSecretOnlyForDeploys',
};
const boundary = (t: Template, env: string) =>
  managedPolicy(t, permissionsBoundaryName(env)).map((entry) => ({
    ...entry,
    Sid: boundaryLabels[actions(entry)[0] ?? ''],
  }));

function statement(statements: Statement[], sid: string): Statement {
  const found = statements.find((s) => s.Sid === sid);
  if (!found) throw new Error(`no statement ${sid}`);
  return found;
}
const list = (value: string | string[] | undefined) =>
  value === undefined ? [] : Array.isArray(value) ? value : [value];
const actions = (s: Statement) => list(s.Action);
const resources = (s: Statement) => list(s.Resource);
const json = (value: unknown) => JSON.stringify(value);
const allows = (statements: Statement[]) => statements.filter((s) => s.Effect === 'Allow');
const onStar = (statements: Statement[]) =>
  allows(statements)
    .filter((s) => resources(s).includes('*'))
    .map((s) => s.Sid)
    .sort();

/** IAM wildcard match: * for any run of characters, ? for one. */
function arnMatches(pattern: string, arn: string): boolean {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`).test(arn);
}

describe('GitHubOidcStack', () => {
  it('needs no CDK bootstrap, so it can create the policies bootstrap uses', () => {
    const { template } = synth();
    const body = template.toJSON() as Record<string, unknown>;
    expect(body).not.toHaveProperty('Parameters.BootstrapVersion');
    expect(body).not.toHaveProperty('Rules.CheckBootstrapVersion');
  });

  it('creates the GitHub OIDC provider once, for the STS audience, and keeps it on delete', () => {
    const { template } = synth();
    template.resourceCountIs('AWS::IAM::OIDCProvider', 1);
    template.hasResourceProperties('AWS::IAM::OIDCProvider', {
      Url: 'https://token.actions.githubusercontent.com',
      ClientIdList: ['sts.amazonaws.com'],
    });
    template.hasResource('AWS::IAM::OIDCProvider', { DeletionPolicy: 'Retain' });
  });

  it('trusts only the expected workflow file on master, in the matching environment', () => {
    const github = role(synthStage('production'), 'longtweet-github-deploy-production');
    expect(github.AssumeRolePolicyDocument.Statement).toEqual([
      {
        Effect: 'Allow',
        Action: 'sts:AssumeRoleWithWebIdentity',
        Principal: { Federated: expect.anything() as unknown },
        Condition: {
          // Exact matches only: no StringLike, no wildcards.
          StringEquals: {
            'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
            'token.actions.githubusercontent.com:sub':
              'repo:ricokahler/longtweet.io:environment:production:job_workflow_ref:ricokahler/longtweet.io/.github/workflows/promote-production.yml@refs/heads/master',
          },
        },
      },
    ]);
    expect(github.MaxSessionDuration).toBe(3600);
    expect(
      json(role(synthStage('staging'), 'longtweet-github-deploy-staging').AssumeRolePolicyDocument),
    ).toContain(
      'environment:staging:job_workflow_ref:ricokahler/longtweet.io/.github/workflows/deploy-staging.yml@refs/heads/master',
    );
  });

  it('lets the GitHub role assume only its stage deploy role and the file publishing role', () => {
    const { template } = synth();
    const policies = (
      Object.values(template.findResources('AWS::IAM::Policy')) as { Properties: PolicyProps }[]
    ).map((r) => r.Properties);
    const forGithub = policies.filter((p) => json(p.Roles).includes('DeployRolestaging'));
    expect(forGithub).toHaveLength(1);
    const statements = forGithub[0]?.PolicyDocument.Statement ?? [];
    expect(statements).toHaveLength(1);
    const assume = statement(statements, 'AssumeStageDeployRoles');
    expect(actions(assume)).toEqual(['sts:AssumeRole', 'sts:TagSession']);
    const targets = json(assume.Resource);
    expect(targets).toContain('CdkDeployRolestaging');
    expect(targets).toContain(':role/cdk-hnb659fds-file-publishing-role-');
    // Not the bootstrap deploy role (AdministratorAccess execution), lookup or images.
    expect(targets).not.toMatch(/cdk-hnb659fds-(deploy|lookup|image-publishing)-role/);
  });

  it('scopes the CDK deploy role to the LongTweet-<env> stack and its own execution role', () => {
    const deploy = role(synthStage('staging'), 'longtweet-cdk-deploy-staging');
    expect(json(deploy.AssumeRolePolicyDocument)).toContain('DeployRolestaging');
    expect(deploy.AssumeRolePolicyDocument.Statement).toHaveLength(1);
    const statements = deploy.Policies?.[0]?.PolicyDocument.Statement ?? [];
    const change = statement(statements, 'ChangeThisStackOnly');
    expect(json(change.Resource)).toContain(':stack/LongTweet-staging/*');
    expect(actions(change)).not.toContain('cloudformation:DeleteStack');
    expect(actions(change)).toContain('cloudformation:UpdateTerminationProtection');
    // A change set cannot import an existing resource into the stack.
    expect(statement(statements, 'NoResourceImports')).toMatchObject({
      Effect: 'Deny',
      Condition: { Null: { 'cloudformation:ImportResourceTypes': 'false' } },
    });
    const pass = statement(statements, 'PassOnlyThisExecutionRole');
    expect(json(pass.Resource)).toContain('ExecutionRolestaging');
    expect(pass.Condition).toEqual({
      StringEquals: { 'iam:PassedToService': 'cloudformation.amazonaws.com' },
    });
    for (const s of statements) expect(actions(s)).not.toContain('*');
    expect(json(statements)).not.toContain('iam:CreateRole');
  });

  it('runs CloudFormation as a role with the three execution policies and the stage boundary', () => {
    const { template } = synth();
    const raw = (
      Object.values(template.findResources('AWS::IAM::Role')) as { Properties: RoleProps }[]
    )
      .map((r) => r.Properties)
      .find((r) => r.RoleName === 'longtweet-cfn-exec-staging');
    expect(raw?.AssumeRolePolicyDocument.Statement).toEqual([
      {
        Effect: 'Allow',
        Action: 'sts:AssumeRole',
        Principal: { Service: 'cloudformation.amazonaws.com' },
      },
    ]);
    expect(json(raw?.PermissionsBoundary)).toContain('PermissionsBoundarystaging');
    expect(raw?.ManagedPolicyArns).toHaveLength(3);
    expect(json(raw?.ManagedPolicyArns)).toContain('ExecutionPolicystaging1');
    expect(json(raw?.ManagedPolicyArns)).toContain('ExecutionPolicystaging2');
    expect(json(raw?.ManagedPolicyArns)).toContain('ExecutionPolicystaging3');
    expect(json(raw?.ManagedPolicyArns)).not.toContain('AdministratorAccess');
  });

  it('keeps every rendered managed policy under the IAM size limit, with room to spare', () => {
    const cases: [string, StageAccess][] = [
      ['staging', {}],
      ['staging', { pins: { ...PINS, healthCheckIds: [] } }],
      ['production', { domain: DOMAIN }],
      ['production', { domain: DOMAIN, pins: PINS }],
    ];
    for (const [env, access] of cases) {
      const policies = managedPolicies(synthStage(env, access));
      // One boundary and three execution policies per stage.
      expect(policies).toHaveLength(4);
      for (const policy of policies) {
        // Resolved for a real 12-digit account: this is what IAM measures.
        const size = json(policy.PolicyDocument).length;
        expect(
          size,
          `${policy.ManagedPolicyName} (${access.pins ? 'pinned' : 'bootstrap'})`,
        ).toBeLessThan(MANAGED_POLICY_MAX_CHARS - 250);
      }
    }
  });

  describe('execution policy, pinned (the steady state)', () => {
    const template = synthStage('production', { domain: DOMAIN, pins: PINS });
    const policy = execution(template, 'production');

    it('uses * only for lists, creates and the DynamoDB key through DynamoDB', () => {
      expect(onStar(policy)).toEqual(['ListAndCreate', 'TableKeyThroughDynamoDb']);
      // Creates of new things, the random string for a new secret, and the
      // log group listing. No service-wide grant, no data or secret read, no
      // distribution create or config.
      expect(actions(statement(policy, 'ListAndCreate'))).toEqual([
        'cloudfront:CreateCachePolicy',
        'cloudfront:CreateFunction',
        'cloudfront:CreateOriginAccessControl',
        'cloudfront:CreateOriginRequestPolicy',
        'cloudfront:CreateResponseHeadersPolicy',
        'logs:DescribeLogGroups',
        'route53:CreateHealthCheck',
        'secretsmanager:GetRandomPassword',
      ]);
      expect(statement(policy, 'TableKeyThroughDynamoDb').Condition).toEqual({
        StringEquals: { 'kms:ViaService': 'dynamodb.us-east-1.amazonaws.com' },
      });
    });

    it('scopes the distribution, the API, its tags, the parts and health checks to exact ids', () => {
      expect(resources(statement(policy, 'StageDistribution'))).toEqual([
        `arn:aws:cloudfront::${ACCOUNT}:distribution/${PINS.distributionId}`,
      ]);
      expect(statement(policy, 'StageDistribution').Condition).toBeUndefined();
      expect(resources(statement(policy, 'StageApi'))).toEqual([
        `arn:aws:apigateway:us-east-1::/apis/${PINS.apiId}`,
        `arn:aws:apigateway:us-east-1::/apis/${PINS.apiId}/*`,
      ]);
      expect(resources(statement(policy, 'StageApiTags'))).toEqual([
        `arn:aws:apigateway:us-east-1::/tags/*${PINS.apiId}*`,
      ]);
      expect(resources(statement(policy, 'StageCloudFrontParts')).sort()).toEqual(
        PINS.cloudFrontParts.map((part) => `arn:aws:cloudfront::${ACCOUNT}:${part}`).sort(),
      );
      expect(resources(statement(policy, 'StageHealthChecks')).sort()).toEqual(
        PINS.healthCheckIds.map((id) => `arn:aws:route53:::healthcheck/${id}`).sort(),
      );
      // No tag-on-create or type-wide grants are left.
      for (const sid of ['CreateTaggedDistribution', 'CreateTaggedApi', 'ApiParts']) {
        expect(policy.find((s) => s.Sid === sid)).toBeUndefined();
      }
      // Only the secrets (matched by name as well) still use the tag.
      const tagScoped = policy.filter((s) => /aws:(Request|Resource)Tag/.test(json(s.Condition)));
      expect(tagScoped.map((s) => s.Sid)).toEqual([
        'CreateStageSecrets',
        'StageSecrets',
        'ResolveDynamicSecrets',
      ]);
    });

    it('reaches the secrets only by name and by the stage tag', () => {
      const names = ['OriginSecret*', 'StateSecret*', 'LongTweet-production-*'].map(
        (name) => `arn:aws:secretsmanager:us-east-1:${ACCOUNT}:secret:${name}`,
      );
      expect(statement(policy, 'CreateStageSecrets')).toMatchObject({
        Action: ['secretsmanager:CreateSecret', 'secretsmanager:TagResource'],
        Resource: names,
        Condition: { StringEquals: { [`aws:RequestTag/${STAGE_TAG_KEY}`]: 'production' } },
      });
      const use = statement(policy, 'StageSecrets');
      expect(resources(use)).toEqual(names);
      expect(actions(use)).not.toContain('secretsmanager:GetSecretValue');
      expect(use.Condition).toEqual({
        StringEquals: { [`aws:ResourceTag/${STAGE_TAG_KEY}`]: 'production' },
      });
      // No other statement can read a secret.
      const readers = allows(policy).filter((s) =>
        actions(s).some(
          (a) =>
            /^secretsmanager:(Get|\*)|^\*$/.test(a) && a !== 'secretsmanager:GetRandomPassword',
        ),
      );
      expect(readers.map((s) => s.Sid)).toEqual(['ResolveDynamicSecrets']);
      expect(resources(statement(readers, 'ResolveDynamicSecrets'))).toEqual([
        `arn:aws:secretsmanager:us-east-1:${ACCOUNT}:secret:OriginSecret*`,
        `arn:aws:secretsmanager:us-east-1:${ACCOUNT}:secret:LongTweet-production-owner-database-*`,
      ]);
    });

    it('reads a distribution configuration (the origin secret) only for this distribution', () => {
      const readers = allows(policy).filter((s) =>
        actions(s).some((a) => /cloudfront:(Get|List)Distribution/.test(a) || a === 'cloudfront:*'),
      );
      expect(readers.map((s) => s.Sid)).toEqual(['StageDistribution']);
      // The untaggable parts may be read by type (no secrets in them), never changed by type.
      const read = statement(policy, 'ReadCloudFrontParts');
      for (const action of actions(read)) expect(action).toMatch(/^cloudfront:Get/);
      expect(json(read.Resource)).not.toContain('distribution');
    });

    it('limits DNS to one zone, one record name and A or AAAA records', () => {
      const dns = statement(policy, 'StageDnsRecords');
      expect(actions(dns)).toEqual(['route53:ChangeResourceRecordSets']);
      expect(resources(dns)).toEqual([`arn:aws:route53:::hostedzone/${DOMAIN.hostedZone.id}`]);
      expect(dns.Condition).toEqual({
        'ForAllValues:StringEquals': {
          'route53:ChangeResourceRecordSetsNormalizedRecordNames': ['longtweet.io'],
          'route53:ChangeResourceRecordSetsRecordTypes': ['A', 'AAAA'],
        },
      });
      expect(resources(statement(policy, 'StageCertificate'))).toEqual([DOMAIN.certificateArn]);
      // A stage without a custom domain cannot change DNS at all.
      const noDomain = execution(synthStage('staging', { pins: PINS }), 'staging');
      expect(json(noDomain)).not.toContain('ChangeResourceRecordSets');
      expect(json(noDomain)).not.toContain('hostedzone');
    });

    it('names only its own stage everywhere else', () => {
      const byName = resources(statement(policy, 'StageByName'));
      for (const expected of [
        `arn:aws:lambda:us-east-1:${ACCOUNT}:function:LongTweet-production-*`,
        `arn:aws:lambda:us-east-1:${ACCOUNT}:layer:*AwsCliLayer*`,
        'arn:aws:s3:::longtweet-production-*',
        `arn:aws:dynamodb:us-east-1:${ACCOUNT}:table/LongTweet-production-*`,
        `arn:aws:logs:us-east-1:${ACCOUNT}:log-group:LongTweet-production-*`,
        `arn:aws:sns:us-east-1:${ACCOUNT}:LongTweet-production-*`,
        `arn:aws:cloudwatch:us-east-1:${ACCOUNT}:alarm:LongTweet-production-*`,
        `arn:aws:budgets::${ACCOUNT}:budget/LongTweet-production-*`,
        `arn:aws:ssm:us-east-1:${ACCOUNT}:parameter/longtweet/production/*`,
      ]) {
        expect(byName).toContain(expected);
      }
      expect(resources(statement(policy, 'StageRoles'))).toEqual([
        `arn:aws:iam::${ACCOUNT}:role/LongTweet-production-*`,
      ]);
      expect(byName).toContain(`arn:aws:events:us-east-1:${ACCOUNT}:rule/LongTweet-production-*`);
      expect(json(policy)).not.toContain('staging');
      // The stage's roles carry inline policies only: nothing can be attached.
      expect(json(policy)).not.toContain('iam:AttachRolePolicy');
      expect(statement(policy, 'PassStageRolesToLambda').Condition).toEqual({
        StringEquals: { 'iam:PassedToService': 'lambda.amazonaws.com' },
      });
      expect(json(policy)).not.toMatch(/iam:Create(User|AccessKey|Policy)/);
    });
  });

  describe('execution policy, bootstrap (first deploy of a stage)', () => {
    const policy = execution(synthStage('staging'), 'staging');

    it('scopes the not-yet-created distribution and API by the stage tag', () => {
      expect(onStar(policy)).toEqual([
        'CreateTaggedDistribution',
        'ListAndCreate',
        'TableKeyThroughDynamoDb',
      ]);
      for (const sid of ['StageDistribution', 'StageApi']) {
        expect(statement(policy, sid).Condition).toEqual({
          StringEquals: { [`aws:ResourceTag/${STAGE_TAG_KEY}`]: 'staging' },
        });
      }
      for (const sid of ['CreateTaggedDistribution', 'CreateTaggedApi']) {
        expect(statement(policy, sid).Condition).toEqual({
          StringEquals: { [`aws:RequestTag/${STAGE_TAG_KEY}`]: 'staging' },
        });
      }
    });
  });

  it('limits production Aurora final snapshots to the owner cluster', () => {
    const deployment = (env: string) =>
      managedPolicy(synthStage(env), cfnExecutionPolicyName(env, 3))
        .filter((s) => actions(s).includes('rds:DeleteDBCluster'))
        .flatMap(resources);

    expect(deployment('production')).toEqual([
      `arn:aws:rds:us-east-1:${ACCOUNT}:*:longtweet-production-owner*`,
      `arn:aws:rds:us-east-1:${ACCOUNT}:cluster-snapshot:longtweet-production-snapshot-ownerdatabase*`,
    ]);
    expect(deployment('staging')).toEqual([
      `arn:aws:rds:us-east-1:${ACCOUNT}:*:longtweet-staging-owner*`,
    ]);
  });

  it('manages only the stage relay and ingest mappings without tag privileges', () => {
    const template = synthStage('staging');
    const owner = managedPolicy(template, cfnExecutionPolicyName('staging', 3));
    const policy = [...execution(template, 'staging'), ...owner];
    const mapping = `arn:aws:lambda:us-east-1:${ACCOUNT}:event-source-mapping:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee`;
    const tagActions = [
      '*',
      'lambda:*',
      'lambda:TagResource',
      'lambda:UntagResource',
      'lambda:ListTags',
    ];
    expect(
      policy.some(
        (entry) =>
          actions(entry).some((action) => tagActions.includes(action)) &&
          resources(entry).some((resource) => arnMatches(resource, mapping)),
      ),
    ).toBe(false);
    const manage = owner.find((entry) =>
      actions(entry).includes('lambda:CreateEventSourceMapping'),
    );
    expect(manage?.Condition).toEqual({
      ArnEquals: {
        'lambda:FunctionArn': ['OwnerStream', 'OwnerIngest'].map(
          (name) => `arn:aws:lambda:us-east-1:${ACCOUNT}:function:LongTweet-staging-${name}`,
        ),
      },
    });
  });

  describe('permissions boundary', () => {
    const pinned = boundary(synthStage('production', { domain: DOMAIN, pins: PINS }), 'production');

    it('allows only stage resources, lists and creates, and service keys through their service', () => {
      expect(onStar(pinned)).toEqual(['ListAndCreate', 'OwnerDeploy', 'ServiceKeys']);
      expect(statement(pinned, 'OwnerDeploy').Condition).toEqual({
        ArnEquals: {
          'aws:PrincipalArn': `arn:aws:iam::${ACCOUNT}:role/longtweet-cfn-exec-production`,
        },
      });
      expect(statement(pinned, 'DashboardBilling')).toMatchObject({
        Action: 'ce:GetCostAndUsage',
        Resource: `arn:aws:billing::${ACCOUNT}:billingview/*`,
      });
      const stage = statement(pinned, 'StageResources');
      expect(json(stage.Resource)).not.toContain('"*"');
      for (const arn of resources(stage)) {
        // Every ARN names the stage, a pinned id, or the app's secret or
        // layer names. No type-wide or account-wide resource.
        expect(arn).toMatch(
          /LongTweet-?produc|longtweet-production|longtweet\/production|cdk-bootstrap|AwsCliLayer|(Origin|State)Secret|E[12]ABCDEFGHIJKL|a1b2c3d4e5|healthcheck\/1{8}|(cache|origin-request|response-headers)-policy\/1{8}/,
        );
      }
      // The untaggable CloudFront parts can be read by type, never changed.
      const read = statement(pinned, 'ReadCloudFrontParts');
      for (const action of actions(read)) expect(action).toMatch(/^cloudfront:Get/);
      // The stage bucket pattern covers its objects too.
      expect(
        arnMatches(
          'arn:aws:s3:::longtweet-production-*',
          'arn:aws:s3:::longtweet-production-sitebucket-abc/posts/x',
        ),
      ).toBe(true);
      // The boundary also allows the API's metrics read. The deploy role
      // has no identity grant for it.
      expect(actions(statement(pinned, 'ListAndCreate'))).toEqual([
        ...actions(
          statement(
            execution(synthStage('production', { pins: PINS }), 'production'),
            'ListAndCreate',
          ),
        ),
        'cloudwatch:GetMetricData',
      ]);
      expect(statement(pinned, 'ServiceKeys').Condition).toEqual({
        StringEquals: {
          'kms:ViaService': [
            'dynamodb.us-east-1.amazonaws.com',
            'ssm.us-east-1.amazonaws.com',
            'rds.us-east-1.amazonaws.com',
          ],
        },
      });
      expect(json(pinned)).not.toContain('aws:ResourceTag');
    });

    it('keeps itself on every role and refuses broad managed policies', () => {
      const self = `arn:aws:iam::${ACCOUNT}:policy/longtweet-permissions-boundary-production`;
      const keep = statement(pinned, 'NewRolesKeepThisBoundary');
      expect(keep).toMatchObject({
        Effect: 'Deny',
        Action: ['iam:CreateRole', 'iam:PutRolePermissionsBoundary'],
        Resource: '*',
        Condition: { StringNotEquals: { 'iam:PermissionsBoundary': self } },
      });
      expect(statement(pinned, 'NoBoundaryRemoval')).toMatchObject({
        Effect: 'Deny',
        Resource: '*',
      });
      // AdministratorAccess, PowerUserAccess or any policy not named for the
      // stage cannot be attached to any role.
      expect(statement(pinned, 'OnlyStagePoliciesAttached')).toEqual({
        Sid: 'OnlyStagePoliciesAttached',
        Effect: 'Deny',
        Action: 'iam:AttachRolePolicy',
        Resource: '*',
        Condition: {
          ArnNotLike: {
            'iam:PolicyARN': [
              'arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole',
              `arn:aws:iam::${ACCOUNT}:policy/LongTweet-production-*`,
            ],
          },
        },
      });
    });

    it('protects the guardrails, the deploy roles, and forbids long-lived credentials', () => {
      const guard = statement(pinned, 'NoGuardrailChanges');
      expect(guard.Effect).toBe('Deny');
      expect(resources(guard)).toEqual([`arn:aws:iam::${ACCOUNT}:policy/longtweet-*`]);
      expect(
        arnMatches(
          resources(guard)[0] ?? '',
          `arn:aws:iam::${ACCOUNT}:policy/longtweet-cfn-execution-production-2`,
        ),
      ).toBe(true);
      const access = statement(pinned, 'NoDeployAccessChanges');
      expect(access).toMatchObject({ Effect: 'Deny', Action: 'iam:*' });
      expect(resources(access)).toEqual([
        `arn:aws:iam::${ACCOUNT}:role/longtweet-*`,
        `arn:aws:iam::${ACCOUNT}:oidc-provider/token.actions.githubusercontent.com`,
      ]);
      expect(actions(statement(pinned, 'NoLongLivedCredentials'))).toEqual(
        expect.arrayContaining(['iam:CreateUser', 'iam:CreateAccessKey']),
      );
    });

    it('lets only the execution role read a distribution configuration (the origin secret)', () => {
      expect(statement(pinned, 'OriginSecretOnlyForDeploys')).toEqual({
        Sid: 'OriginSecretOnlyForDeploys',
        Effect: 'Deny',
        Action: [
          'cloudfront:GetDistribution',
          'cloudfront:GetDistributionConfig',
          'cloudfront:ListDistributions*',
        ],
        Resource: '*',
        Condition: {
          ArnNotEquals: {
            'aws:PrincipalArn': `arn:aws:iam::${ACCOUNT}:role/longtweet-cfn-exec-production`,
          },
        },
      });
    });

    it('adds tag-scoped CloudFront and API access only while bootstrapping', () => {
      const bootstrap = boundary(synthStage('staging'), 'staging');
      expect(onStar(bootstrap)).toEqual([
        'CreateTaggedForStage',
        'ListAndCreate',
        'OwnerDeploy',
        'ServiceKeys',
        'TaggedForStage',
      ]);
      expect(statement(bootstrap, 'TaggedForStage')).toMatchObject({
        Action: ['cloudfront:*', 'apigateway:*'],
        Condition: { StringEquals: { [`aws:ResourceTag/${STAGE_TAG_KEY}`]: 'staging' } },
      });
    });
  });

  it('prints the bootstrap command that limits even manual CDK deploys', () => {
    const { template } = synth();
    const outputs = template.findOutputs('BootstrapCommand') as Record<string, { Value: unknown }>;
    const value = String(resolve(Object.values(outputs)[0]?.Value));
    expect(value).toContain(
      `--cloudformation-execution-policies arn:aws:iam::${ACCOUNT}:policy/longtweet-cfn-execution-staging-1,arn:aws:iam::${ACCOUNT}:policy/longtweet-cfn-execution-staging-2,arn:aws:iam::${ACCOUNT}:policy/longtweet-cfn-execution-staging-3`,
    );
    expect(value).toContain('--custom-permissions-boundary longtweet-permissions-boundary-staging');
  });

  it('creates no IAM users or access keys', () => {
    const { template } = synth({ environments: ['staging', 'production'], sharedAccount: true });
    template.resourceCountIs('AWS::IAM::User', 0);
    template.resourceCountIs('AWS::IAM::AccessKey', 0);
  });

  it('reuses an existing provider instead of creating a second one', () => {
    const arn = `arn:aws:iam::${ACCOUNT}:oidc-provider/token.actions.githubusercontent.com`;
    const { template } = synth({ existingProviderArn: arn });
    template.resourceCountIs('AWS::IAM::OIDCProvider', 0);
    template.hasResourceProperties('AWS::IAM::Role', {
      RoleName: 'longtweet-github-deploy-staging',
      AssumeRolePolicyDocument: {
        Statement: [Match.objectLike({ Principal: { Federated: arn } })],
      },
    });
  });

  it('refuses production next to another environment unless the shared account is accepted', () => {
    const both = { environments: ['staging', 'production'] };
    expect(() => synth({ ...both })).toThrow(/separate AWS account for production/);
    const { stack, template } = synth({ ...both, sharedAccount: true });
    Annotations.fromStack(stack).hasWarning('*', Match.stringLikeRegexp('shares an account'));
    expect(
      roles(template)
        .map((r) => r.RoleName)
        .sort(),
    ).toEqual([
      'longtweet-cdk-deploy-production',
      'longtweet-cdk-deploy-staging',
      'longtweet-cfn-exec-production',
      'longtweet-cfn-exec-staging',
      'longtweet-github-deploy-production',
      'longtweet-github-deploy-staging',
    ]);
    // Each stage's policies name only that stage.
    expect(json(execution(template, 'production'))).not.toContain('staging');
    expect(json(execution(template, 'staging'))).not.toContain('production');
  });

  it('outputs each role ARN under the name of the GitHub variable it goes into', () => {
    const outputs = synthStage('production').findOutputs('*') as Record<
      string,
      { Description?: string }
    >;
    expect(Object.values(outputs).map((o) => o.Description)).toEqual(
      expect.arrayContaining([expect.stringContaining('AWS_PRODUCTION_ROLE_ARN') as unknown]),
    );
  });

  it('rejects bad input', () => {
    expect(() => synth({ repository: 'not-a-repo' })).toThrow(/owner\/name/);
    expect(() => synth({ environments: [] })).toThrow(/at least one/);
    expect(() => synth({ environments: ['Prod*'] })).toThrow(/environment/);
    expect(() => synth({ environments: ['preview'] })).toThrow(/no workflow file/);
  });
});

describe('pinsFromStackResources', () => {
  const resource = (type: string, id: string, stack = 'LongTweet-staging') => ({
    StackName: stack,
    ResourceType: type,
    PhysicalResourceId: id,
    LogicalResourceId: 'X',
  });
  const output = {
    StackResources: [
      resource('AWS::CloudFront::Distribution', 'E1ABCDEFGHIJKL'),
      resource('AWS::ApiGatewayV2::Api', 'a1b2c3d4e5'),
      resource('AWS::CloudFront::OriginAccessControl', 'E2ABCDEFGHIJKL'),
      resource('AWS::CloudFront::CachePolicy', '11111111-2222-3333-4444-555555555555'),
      resource('AWS::CloudFront::OriginRequestPolicy', '11111111-2222-3333-4444-555555555556'),
      resource('AWS::CloudFront::ResponseHeadersPolicy', '11111111-2222-3333-4444-555555555557'),
      resource('AWS::Route53::HealthCheck', '11111111-2222-3333-4444-555555555558'),
      resource('AWS::Lambda::Function', 'LongTweet-staging-ApiFunction-abc'),
      resource('AWS::S3::Bucket', 'longtweet-staging-sitebucket-abc'),
    ],
  };

  it('reads the ids of the random-id resources from describe-stack-resources output', () => {
    expect(pinsFromStackResources('staging', output)).toEqual({
      distributionId: 'E1ABCDEFGHIJKL',
      apiId: 'a1b2c3d4e5',
      cloudFrontParts: [
        'cache-policy/11111111-2222-3333-4444-555555555555',
        'origin-access-control/E2ABCDEFGHIJKL',
        'origin-request-policy/11111111-2222-3333-4444-555555555556',
        'response-headers-policy/11111111-2222-3333-4444-555555555557',
      ],
      healthCheckIds: ['11111111-2222-3333-4444-555555555558'],
    });
  });

  it("refuses another stack's resources, an undeployed stage and ids that are not ids", () => {
    expect(() => pinsFromStackResources('production', output)).toThrow(
      /not from LongTweet-production/,
    );
    expect(() =>
      pinsFromStackResources('staging', { StackResources: [resource('AWS::S3::Bucket', 'b')] }),
    ).toThrow(/no distribution or API yet/);
    expect(() =>
      pinsFromStackResources('staging', {
        StackResources: [resource('AWS::CloudFront::Distribution', '*')],
      }),
    ).toThrow(/unexpected id/);
    expect(() => pinsFromStackResources('staging', {})).toThrow(/describe-stack-resources/);
  });
});

describe('stage stacks deployed through GitHub Actions', () => {
  let webAssetsDir: string;

  beforeAll(() => {
    webAssetsDir = mkdtempSync(path.join(tmpdir(), 'longtweet-deploy-access-'));
    mkdirSync(path.join(webAssetsDir, 'assets'));
    writeFileSync(path.join(webAssetsDir, 'index.html'), '<!doctype html><html></html>');
    writeFileSync(path.join(webAssetsDir, '404.html'), '<!doctype html><html></html>');
    writeFileSync(path.join(webAssetsDir, 'healthchk.html'), '<!doctype html><html></html>');
    writeFileSync(path.join(webAssetsDir, 'assets', 'app.js'), '');
  });
  afterAll(() => rmSync(webAssetsDir, { recursive: true, force: true }));

  function stageStack(stage: string) {
    const app = new App();
    const stack = new LongTweetStack(app, stackName(stage), {
      config: stageConfig(stage),
      webAssetsDir,
      env: { account: ACCOUNT, region: DEPLOY_REGION },
      synthesizer: deployAccessSynthesizer(stage),
      monitoring: monitorStack,
    });
    applyDeployGuardrails(stack, stage);
    const artifact = app.synth().getStackByName(stack.stackName);
    return { stack, artifact, template: Template.fromStack(stack) };
  }

  it('deploys staging and production through their own roles, not the bootstrap ones', () => {
    for (const stage of ['staging', 'production']) {
      const { artifact } = stageStack(stage);
      expect(artifact.assumeRoleArn).toBe(
        `arn:\${AWS::Partition}:iam::${ACCOUNT}:role/longtweet-cdk-deploy-${stage}`,
      );
      expect(artifact.cloudFormationExecutionRoleArn).toBe(
        `arn:\${AWS::Partition}:iam::${ACCOUNT}:role/longtweet-cfn-exec-${stage}`,
      );
    }
  });

  it("puts the stage's permissions boundary on every role in the stack", () => {
    const { template } = stageStack('staging');
    const all = roles(template);
    // The API Lambda's role and the site deploy role at least.
    expect(all.length).toBeGreaterThanOrEqual(2);
    for (const r of all) {
      expect(json(r.PermissionsBoundary)).toContain(
        'policy/longtweet-permissions-boundary-staging',
      );
    }
  });

  it('creates only resources the execution policy can reach by name, tag or pin', () => {
    for (const stage of ['staging', 'production']) {
      const { template } = stageStack(stage);
      const policy = execution(synthStage(stage), stage);
      const body = template.toJSON() as {
        Resources: Record<string, { Type: string; Properties?: { Name?: string } }>;
      };
      // CloudFront Functions are named by CDK; the patterns must match them.
      const patterns = resources(statement(policy, 'StageCloudFrontFunctions'));
      const functions = propsOf<{ Name: string }>(template, 'AWS::CloudFront::Function');
      expect(functions.length).toBeGreaterThan(0);
      for (const f of functions) {
        const arn = `arn:aws:cloudfront::${ACCOUNT}:function/${f.Name}`;
        expect(
          patterns.some((p) => arnMatches(p, arn)),
          f.Name,
        ).toBe(true);
      }
      // Layers and secrets are named after their logical ids.
      const byName = resources(statement(policy, 'StageByName'));
      const secrets = resources(statement(policy, 'StageSecrets'));
      for (const [logicalId, r] of Object.entries(body.Resources)) {
        if (r.Type === 'AWS::Lambda::LayerVersion') {
          const arn = `arn:aws:lambda:us-east-1:${ACCOUNT}:layer:${logicalId}`;
          expect(
            byName.some((p) => arnMatches(p, arn)),
            logicalId,
          ).toBe(true);
        }
        if (r.Type === 'AWS::SecretsManager::Secret') {
          const name = r.Properties?.Name ?? `${logicalId}-AbCdEfGhIjKl`;
          const arn = `arn:aws:secretsmanager:us-east-1:${ACCOUNT}:secret:${name}-a1B2c3`;
          expect(
            secrets.some((p) => arnMatches(p, arn)),
            logicalId,
          ).toBe(true);
        }
      }
      // Every resource type in the stack is one the policy was written for.
      const known = new Set([
        'AWS::ApiGatewayV2::Api',
        'AWS::ApiGatewayV2::Integration',
        'AWS::ApiGatewayV2::Route',
        'AWS::ApiGatewayV2::Stage',
        'AWS::Budgets::Budget',
        'AWS::CDK::Metadata',
        'AWS::CloudFront::CachePolicy',
        'AWS::CloudFront::Distribution',
        'AWS::CloudFront::Function',
        'AWS::CloudFront::OriginAccessControl',
        'AWS::CloudFront::OriginRequestPolicy',
        'AWS::CloudFront::ResponseHeadersPolicy',
        'AWS::CloudWatch::Alarm',
        'AWS::CloudWatch::Dashboard',
        'AWS::DynamoDB::Table',
        'AWS::Events::Rule',
        'AWS::EC2::VPC',
        'AWS::EC2::Subnet',
        'AWS::EC2::RouteTable',
        'AWS::EC2::SubnetRouteTableAssociation',
        'AWS::EC2::SecurityGroup',
        'AWS::EC2::SecurityGroupEgress',
        'AWS::RDS::DBCluster',
        'AWS::RDS::DBInstance',
        'AWS::RDS::DBSubnetGroup',
        'AWS::SQS::Queue',
        'AWS::SQS::QueuePolicy',
        'AWS::Lambda::EventSourceMapping',
        'AWS::SecretsManager::SecretTargetAttachment',
        'AWS::CloudFormation::CustomResource',
        'AWS::IAM::Policy',
        'AWS::IAM::Role',
        'AWS::Lambda::Function',
        'AWS::Lambda::LayerVersion',
        'AWS::Lambda::Permission',
        'AWS::Logs::LogGroup',
        'AWS::Logs::MetricFilter',
        'AWS::Route53::HealthCheck',
        'AWS::S3::Bucket',
        'AWS::S3::BucketPolicy',
        'AWS::SNS::Subscription',
        'AWS::SNS::Topic',
        'AWS::SNS::TopicPolicy',
        'AWS::SSM::Parameter',
        'AWS::SecretsManager::Secret',
        'Custom::AWS',
        'Custom::CDKBucketDeployment',
      ]);
      const unknown = [...new Set(Object.values(body.Resources).map((r) => r.Type))].filter(
        (type) => !known.has(type),
      );
      // A new resource type needs a scoped grant in executionPolicyParts first.
      expect(unknown, `${stage}: add a scoped grant for these types`).toEqual([]);
    }
  });

  it('attaches no managed policy to any role and tags all secrets for the stage', () => {
    const { template } = stageStack('production');
    for (const r of roles(template)) expect(r.ManagedPolicyArns).toBeUndefined();
    const secrets = propsOf<{ Tags?: { Key: string; Value: string }[] }>(
      template,
      'AWS::SecretsManager::Secret',
    );
    expect(secrets).toHaveLength(7);
    for (const secret of secrets) {
      expect(secret.Tags).toContainEqual({ Key: STAGE_TAG_KEY, Value: 'production' });
    }
  });

  it('tags the stage so the first deploy can scope its distribution and API', () => {
    const { template } = stageStack('staging');
    template.hasResourceProperties('AWS::CloudFront::Distribution', {
      Tags: Match.arrayWith([{ Key: STAGE_TAG_KEY, Value: 'staging' }]),
    });
    template.hasResourceProperties('AWS::ApiGatewayV2::Api', {
      Tags: Match.objectLike({ [STAGE_TAG_KEY]: 'staging' }),
    });
  });

  it('leaves personal dev stages on the default bootstrap roles', () => {
    expect(deployAccessSynthesizer('dev-rico')).toBeUndefined();
    const { template } = stageStack('dev-rico');
    for (const r of roles(template)) expect(r.PermissionsBoundary).toBeUndefined();
  });
});

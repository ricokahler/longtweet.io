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
  LONGTWEET_SERVICES,
  PERMISSIONS_BOUNDARY_NAME,
  STAGE_TAG_KEY,
} from '../lib/github-oidc-stack';
import { LongTweetStack } from '../lib/longtweet-stack';
import { monitorStack } from '../lib/monitoring';

/** The parts of synthesized IAM resources the tests read. */
interface Statement {
  Sid?: string;
  Effect: string;
  Action: string | string[];
  Resource?: unknown;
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

function synth(props: Partial<GitHubOidcStackProps> = {}) {
  const app = new App();
  const stack = new GitHubOidcStack(app, 'LongTweet-GitHubOidc', {
    env: { account: ACCOUNT, region: 'us-east-1' },
    environments: ['staging'],
    ...props,
  });
  return { stack, template: Template.fromStack(stack) };
}

function propsOf<T>(template: Template, type: string): T[] {
  return (Object.values(template.findResources(type)) as { Properties: T }[]).map(
    (r) => r.Properties,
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
function managedPolicy(t: Template, name: string): ManagedPolicyProps {
  const found = managedPolicies(t).filter((p) => p.ManagedPolicyName === name);
  expect(found, name).toHaveLength(1);
  const [first] = found;
  if (!first) throw new Error(name);
  return first;
}
function statement(statements: Statement[], sid: string): Statement {
  const found = statements.find((s) => s.Sid === sid);
  if (!found) throw new Error(`no statement ${sid}`);
  return found;
}
const actions = (s: Statement) => (Array.isArray(s.Action) ? s.Action : [s.Action]);
const json = (value: unknown) => JSON.stringify(value);

describe('GitHubOidcStack', () => {
  it('needs no CDK bootstrap, so it can create the policies bootstrap uses', () => {
    const { template } = synth();
    // CliCredentialsStackSynthesizer: no bootstrap version parameter or rule.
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
    const { template } = synth({ environments: ['production'] });
    const github = role(template, 'longtweet-github-deploy-production');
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
    const staging = synth().template;
    expect(
      json(role(staging, 'longtweet-github-deploy-staging').AssumeRolePolicyDocument),
    ).toContain(
      'environment:staging:job_workflow_ref:ricokahler/longtweet.io/.github/workflows/deploy-staging.yml@refs/heads/master',
    );
  });

  it('lets the GitHub role assume only its stage deploy role and the file publishing role', () => {
    const { template } = synth();
    const policies = propsOf<PolicyProps>(template, 'AWS::IAM::Policy');
    const forGithub = policies.filter((p) => json(p.Roles).includes('DeployRolestaging'));
    expect(forGithub).toHaveLength(1);
    const statements = forGithub[0]?.PolicyDocument.Statement ?? [];
    expect(statements).toHaveLength(1);
    const assume = statement(statements, 'AssumeStageDeployRoles');
    expect(actions(assume)).toEqual(['sts:AssumeRole', 'sts:TagSession']);
    const resources = json(assume.Resource);
    expect(resources).toContain('CdkDeployRolestaging');
    expect(resources).toContain(':role/cdk-hnb659fds-file-publishing-role-');
    // Not the bootstrap deploy role (AdministratorAccess execution), lookup or images.
    expect(resources).not.toMatch(/cdk-hnb659fds-(deploy|lookup|image-publishing)-role/);
  });

  it('scopes the CDK deploy role to the LongTweet-<env> stack and its own execution role', () => {
    const { template } = synth();
    const deploy = role(template, 'longtweet-cdk-deploy-staging');
    expect(json(deploy.AssumeRolePolicyDocument)).toContain('DeployRolestaging');
    expect(deploy.AssumeRolePolicyDocument.Statement).toHaveLength(1);
    const statements = deploy.Policies?.[0]?.PolicyDocument.Statement ?? [];
    const change = statement(statements, 'ChangeThisStackOnly');
    expect(json(change.Resource)).toContain(':stack/LongTweet-staging/*');
    expect(actions(change)).not.toContain('cloudformation:DeleteStack');
    expect(actions(change)).toContain('cloudformation:UpdateTerminationProtection');
    const pass = statement(statements, 'PassOnlyThisExecutionRole');
    expect(json(pass.Resource)).toContain('ExecutionRolestaging');
    expect(pass.Condition).toEqual({
      StringEquals: { 'iam:PassedToService': 'cloudformation.amazonaws.com' },
    });
    // No statement allows every action, and nothing outside CloudFormation
    // reads, staged templates, the bootstrap version and the key.
    for (const s of statements) expect(actions(s)).not.toContain('*');
    expect(json(statements)).not.toContain('iam:CreateRole');
  });

  it('runs CloudFormation as a role with the limited execution policy and the boundary', () => {
    const { template } = synth();
    const exec = role(template, 'longtweet-cfn-exec-staging');
    expect(exec.AssumeRolePolicyDocument.Statement).toEqual([
      {
        Effect: 'Allow',
        Action: 'sts:AssumeRole',
        Principal: { Service: 'cloudformation.amazonaws.com' },
      },
    ]);
    expect(json(exec.PermissionsBoundary)).toContain('PermissionsBoundary');
    expect(json(exec.ManagedPolicyArns)).toContain('ExecutionPolicy');
    expect(json(exec.ManagedPolicyArns)).not.toContain('AdministratorAccess');
  });

  it('scopes every change to the stage, by name or by tag, and lists each wildcard', () => {
    const { template } = synth({ environments: ['staging'] });
    const policy = managedPolicy(template, cfnExecutionPolicyName('staging')).PolicyDocument
      .Statement;
    // Only these statements may use Resource "*", each with a reason in the code.
    const wildcard = policy.filter((st) => json(st.Resource) === '"*"').map((st) => st.Sid);
    expect(wildcard.sort()).toEqual(
      [
        'CreateNewUntaggable',
        'CreateTaggedDistribution',
        'ReadConfiguration',
        'TableKeyThroughDynamoDb',
      ].sort(),
    );
    for (const st of policy) {
      expect(actions(st)).not.toContain('*');
      if (json(st.Resource) === '"*"') {
        // No service-wide grant on everything.
        for (const a of actions(st)) expect(a).not.toMatch(/:\*$/);
      }
    }
    // Reads never include data: object contents, items, log events.
    const reads = actions(statement(policy, 'ReadConfiguration'));
    for (const a of [
      's3:GetObject',
      'dynamodb:GetItem',
      'dynamodb:Query',
      'logs:GetLogEvents',
      'ssm:GetParameter',
    ]) {
      expect(reads).not.toContain(a);
    }
    expect(reads.some((a) => /^(s3|dynamodb|logs|lambda):Get\*$/.test(a))).toBe(false);
    // The tag conditions on the random-id resources.
    for (const sid of ['StageDistribution', 'StageApi', 'StageApiTags']) {
      expect(statement(policy, sid).Condition).toEqual({
        StringEquals: { 'aws:ResourceTag/longtweet:stage': 'staging' },
      });
    }
    for (const sid of ['CreateTaggedDistribution', 'CreateTaggedApi']) {
      expect(statement(policy, sid).Condition).toEqual({
        StringEquals: { 'aws:RequestTag/longtweet:stage': 'staging' },
      });
    }
    // The stage's own names.
    const byName: Record<string, string> = {
      StageFunctions: ':function:LongTweet-staging-*',
      StageBuckets: ':::longtweet-staging-*',
      StageTables: ':table/LongTweet-staging-*',
      StageLogGroups: ':log-group:LongTweet-staging-*',
      StageTopics: ':LongTweet-staging-*',
      StageAlarmsAndDashboard: ':alarm:LongTweet-staging-*',
      StageBudget: ':budget/LongTweet-staging-*',
      StageParameters: ':parameter/longtweet/staging/*',
      StageCloudFrontFunctions: ':function/us-east-1LongTweet*',
      StageRoles: ':role/LongTweet-staging-*',
    };
    for (const [sid, pattern] of Object.entries(byName)) {
      expect(json(statement(policy, sid).Resource), sid).toContain(pattern);
    }
    expect(statement(policy, 'OnlyLambdaBasicExecution').Condition).toEqual({
      ArnEquals: {
        'iam:PolicyARN': 'arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole',
      },
    });
    expect(statement(policy, 'PassStageRolesToLambda').Condition).toEqual({
      StringEquals: { 'iam:PassedToService': 'lambda.amazonaws.com' },
    });
    expect(json(policy)).not.toMatch(/iam:Create(User|AccessKey|Policy)/);
  });

  it('gives each stage its own execution policy that names only that stage', () => {
    const { template } = synth({ environments: ['staging', 'production'], sharedAccount: true });
    const production = json(managedPolicy(template, cfnExecutionPolicyName('production')));
    expect(production).toContain('LongTweet-production-');
    expect(production).not.toContain('staging');
    expect(json(role(template, 'longtweet-cfn-exec-production').ManagedPolicyArns)).toContain(
      'ExecutionPolicyproduction',
    );
  });

  it('builds a boundary that keeps itself on every new role and protects the guardrails', () => {
    const { template } = synth();
    const boundary = managedPolicy(template, PERMISSIONS_BOUNDARY_NAME).PolicyDocument.Statement;
    expect(actions(statement(boundary, 'OnlyLongTweetServices')).sort()).toEqual(
      [...LONGTWEET_SERVICES.map((s) => `${s}:*`), 'iam:*'].sort(),
    );
    const keep = statement(boundary, 'NewRolesKeepThisBoundary');
    expect(keep.Effect).toBe('Deny');
    expect(actions(keep)).toEqual(['iam:CreateRole', 'iam:PutRolePermissionsBoundary']);
    expect(json(keep.Condition)).toContain(`policy/${PERMISSIONS_BOUNDARY_NAME}`);
    expect(statement(boundary, 'NoBoundaryRemoval').Effect).toBe('Deny');
    const guard = statement(boundary, 'NoGuardrailChanges');
    expect(guard.Effect).toBe('Deny');
    expect(json(guard.Resource)).toContain(`policy/${PERMISSIONS_BOUNDARY_NAME}`);
    expect(json(guard.Resource)).toContain('policy/longtweet-cfn-execution-*');
    const access = statement(boundary, 'NoDeployAccessChanges');
    expect(access.Effect).toBe('Deny');
    for (const name of [
      'longtweet-github-deploy-*',
      'longtweet-cdk-deploy-*',
      'longtweet-cfn-exec-*',
    ]) {
      expect(json(access.Resource)).toContain(`role/${name}`);
    }
    expect(json(access.Resource)).toContain('oidc-provider/token.actions.githubusercontent.com');
    expect(actions(statement(boundary, 'NoLongLivedCredentials'))).toEqual(
      expect.arrayContaining(['iam:CreateUser', 'iam:CreateAccessKey']),
    );
  });

  it('prints the bootstrap command that limits even manual CDK deploys', () => {
    const { template } = synth();
    const outputs = template.findOutputs('BootstrapCommand') as Record<string, { Value: unknown }>;
    const value = json(Object.values(outputs)[0]?.Value);
    expect(value).toContain('--cloudformation-execution-policies');
    expect(value).toContain(`policy/${cfnExecutionPolicyName('staging')}`);
    expect(value).toContain(`--custom-permissions-boundary ${PERMISSIONS_BOUNDARY_NAME}`);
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
  });

  it('outputs each role ARN under the name of the GitHub variable it goes into', () => {
    const { template } = synth({ environments: ['production'] });
    const outputs = template.findOutputs('*') as Record<string, { Description?: string }>;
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

describe('stage stacks deployed through GitHub Actions', () => {
  let webAssetsDir: string;

  beforeAll(() => {
    webAssetsDir = mkdtempSync(path.join(tmpdir(), 'longtweet-deploy-access-'));
    mkdirSync(path.join(webAssetsDir, 'assets'));
    writeFileSync(path.join(webAssetsDir, 'index.html'), '<!doctype html><html></html>');
    writeFileSync(path.join(webAssetsDir, '404.html'), '<!doctype html><html></html>');
    writeFileSync(path.join(webAssetsDir, 'assets', 'app.js'), '');
  });
  afterAll(() => rmSync(webAssetsDir, { recursive: true, force: true }));

  function stageStack(stage: string) {
    const app = new App({ context: { alarmEmail: 'ops@example.com' } });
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

  it('puts the permissions boundary on every role in the stack, helper Lambdas included', () => {
    const { template } = stageStack('staging');
    const all = roles(template);
    // The API Lambda's role and the site deploy role at least.
    expect(all.length).toBeGreaterThanOrEqual(2);
    for (const r of all) {
      expect(json(r.PermissionsBoundary)).toContain(`policy/${PERMISSIONS_BOUNDARY_NAME}`);
    }
  });

  it('tags the stage so the execution policy can tell its distribution and API apart', () => {
    const { template } = stageStack('staging');
    const stageTag = { Key: STAGE_TAG_KEY, Value: 'staging' };
    template.hasResourceProperties('AWS::CloudFront::Distribution', {
      Tags: Match.arrayWith([stageTag]),
    });
    template.hasResourceProperties('AWS::ApiGatewayV2::Api', {
      Tags: Match.objectLike({ [STAGE_TAG_KEY]: 'staging' }),
    });
    // CloudFront Function names match the execution policy's name pattern.
    const functions = propsOf<{ Name: string }>(template, 'AWS::CloudFront::Function');
    expect(functions.length).toBeGreaterThan(0);
    for (const f of functions) expect(f.Name).toMatch(/^us-east-1LongTweet/);
  });

  it('leaves personal dev stages on the default bootstrap roles', () => {
    expect(deployAccessSynthesizer('dev-rico')).toBeUndefined();
    const { template } = stageStack('dev-rico');
    for (const r of roles(template)) expect(r.PermissionsBoundary).toBeUndefined();
  });
});

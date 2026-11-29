import { App } from 'aws-cdk-lib';
import { Annotations, Match, Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { GitHubOidcStack, type GitHubOidcStackProps } from '../lib/github-oidc-stack';

/** The parts of synthesized IAM resources the tests read. */
interface Statement {
  Effect: string;
  Action: string | string[];
  Resource?: unknown;
  Principal?: unknown;
  Condition?: unknown;
}
interface RoleProps {
  RoleName: string;
  MaxSessionDuration: number;
  ManagedPolicyArns?: unknown;
  AssumeRolePolicyDocument: { Statement: Statement[] };
}
interface PolicyProps {
  PolicyDocument: { Statement: Statement[] };
}

/** Both roles in one account, so the tests can check both side by side. */
function synth(props: Partial<GitHubOidcStackProps> = {}) {
  const app = new App();
  const stack = new GitHubOidcStack(app, 'LongTweet-GitHubOidc', {
    env: { account: '111111111111', region: 'us-east-1' },
    environments: ['staging', 'production'],
    sharedAccount: true,
    ...props,
  });
  return { stack, template: Template.fromStack(stack) };
}

function propsOf<T>(template: Template, type: string): T[] {
  return (Object.values(template.findResources(type)) as { Properties: T }[]).map(
    (r) => r.Properties,
  );
}

const roles = (template: Template) => propsOf<RoleProps>(template, 'AWS::IAM::Role');
const policies = (template: Template) => propsOf<PolicyProps>(template, 'AWS::IAM::Policy');

function onlyStatement(policy: PolicyProps | undefined): Statement {
  expect(policy?.PolicyDocument.Statement).toHaveLength(1);
  const statement = policy?.PolicyDocument.Statement[0];
  if (!statement) throw new Error('no statement');
  return statement;
}

describe('GitHubOidcStack', () => {
  it('creates the GitHub OIDC provider once, for the STS audience, and keeps it on delete', () => {
    const { template } = synth();
    template.resourceCountIs('AWS::IAM::OIDCProvider', 1);
    template.hasResourceProperties('AWS::IAM::OIDCProvider', {
      Url: 'https://token.actions.githubusercontent.com',
      ClientIdList: ['sts.amazonaws.com'],
    });
    template.hasResource('AWS::IAM::OIDCProvider', { DeletionPolicy: 'Retain' });
  });

  it('creates one deploy role per environment, trusting only that environment of this repo', () => {
    const { template, stack } = synth();
    const all = roles(template);
    expect(all.map((r) => r.RoleName).sort()).toEqual([
      'longtweet-github-deploy-production',
      'longtweet-github-deploy-staging',
    ]);
    for (const env of ['staging', 'production']) {
      const role = all.find((r) => r.RoleName === `longtweet-github-deploy-${env}`);
      expect(role?.AssumeRolePolicyDocument.Statement).toEqual([
        {
          Effect: 'Allow',
          Action: 'sts:AssumeRoleWithWebIdentity',
          Principal: { Federated: expect.anything() as unknown },
          Condition: {
            // Exact matches only: no StringLike, no wildcards.
            StringEquals: {
              'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
              'token.actions.githubusercontent.com:sub': `repo:ricokahler/longtweet.io:environment:${env}`,
            },
          },
        },
      ]);
      expect(role?.MaxSessionDuration).toBe(3600);
      expect(stack.deployRoles[env]).toBeDefined();
    }
  });

  it('lets a deploy role do nothing but assume the CDK bootstrap roles', () => {
    const { template } = synth();
    const all = policies(template);
    expect(all).toHaveLength(2);
    for (const policy of all) {
      const statement = onlyStatement(policy);
      expect(statement.Effect).toBe('Allow');
      expect(statement.Action).toEqual(['sts:AssumeRole', 'sts:TagSession']);
      const resources = JSON.stringify(statement.Resource);
      for (const kind of [
        'deploy-role',
        'file-publishing-role',
        'image-publishing-role',
        'lookup-role',
      ]) {
        expect(resources).toContain(`:role/cdk-hnb659fds-${kind}-`);
      }
      expect(statement.Resource).toHaveLength(4);
      expect(resources).not.toMatch(/"\*"/);
    }
    // No managed policies attached either.
    for (const role of roles(template)) {
      expect(role.ManagedPolicyArns).toBeUndefined();
    }
  });

  it('creates no IAM users or access keys', () => {
    const { template } = synth();
    template.resourceCountIs('AWS::IAM::User', 0);
    template.resourceCountIs('AWS::IAM::AccessKey', 0);
  });

  it('reuses an existing provider instead of creating a second one', () => {
    const arn = 'arn:aws:iam::111111111111:oidc-provider/token.actions.githubusercontent.com';
    const { template } = synth({ existingProviderArn: arn });
    template.resourceCountIs('AWS::IAM::OIDCProvider', 0);
    template.hasResourceProperties('AWS::IAM::Role', {
      AssumeRolePolicyDocument: {
        Statement: [Match.objectLike({ Principal: { Federated: arn } })],
      },
    });
  });

  it('supports a custom qualifier and more regions', () => {
    const { template } = synth({
      environments: ['staging'],
      cdkQualifier: 'lt2026',
      regions: ['us-east-1', 'us-west-2'],
    });
    expect(roles(template).map((r) => r.RoleName)).toEqual(['longtweet-github-deploy-staging']);
    const statement = onlyStatement(policies(template)[0]);
    const resources = JSON.stringify(statement.Resource);
    expect(resources).toContain('cdk-lt2026-deploy-role-');
    expect(resources).toContain('-us-west-2');
    expect(statement.Resource).toHaveLength(8);
  });

  it('outputs each role ARN under the name of the GitHub variable it goes into', () => {
    const { template } = synth();
    const outputs = template.findOutputs('*') as Record<string, { Description?: string }>;
    const descriptions = Object.values(outputs).map((o) => o.Description);
    expect(descriptions).toEqual(
      expect.arrayContaining([
        expect.stringContaining('AWS_STAGING_ROLE_ARN') as unknown,
        expect.stringContaining('AWS_PRODUCTION_ROLE_ARN') as unknown,
      ]),
    );
  });

  it('refuses production next to another environment unless the shared account is accepted', () => {
    expect(() => synth({ sharedAccount: false })).toThrow(/separate AWS account for production/);
    expect(() => synth({ sharedAccount: undefined })).toThrow(
      /separate AWS account for production/,
    );
    const { stack } = synth({ sharedAccount: true });
    Annotations.fromStack(stack).hasWarning(
      '*',
      Match.stringLikeRegexp('can deploy production without the production approval'),
    );
  });

  it('needs no opt-in for one environment per account', () => {
    for (const env of ['staging', 'production']) {
      const { template, stack } = synth({ environments: [env], sharedAccount: undefined });
      expect(roles(template).map((r) => r.RoleName)).toEqual([`longtweet-github-deploy-${env}`]);
      Annotations.fromStack(stack).hasNoWarning('*', Match.anyValue());
    }
  });

  it('rejects bad input', () => {
    expect(() => synth({ repository: 'not-a-repo' })).toThrow(/owner\/name/);
    expect(() => synth({ environments: [] })).toThrow(/at least one/);
    expect(() => synth({ environments: ['Prod*'] })).toThrow(/environment/);
  });
});

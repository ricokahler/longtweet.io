/**
 * GitHub Actions deploy access, with no long-lived AWS keys and no path to
 * administrator access.
 *
 * A small stack, deployed by hand once per AWS account with the deployer's own
 * credentials (see docs/runbook.md, "One-time setup"). It needs no CDK
 * bootstrap, so it can create the policies that bootstrap then uses. Per
 * account it creates:
 *
 * - the IAM OIDC identity provider for GitHub Actions, unless the account
 *   already has one;
 * - `longtweet-permissions-boundary`, a permissions boundary that every role in
 *   a Long Tweet stage carries. It allows only the AWS services Long Tweet
 *   uses, and denies creating a role without the boundary, removing a
 *   boundary, editing these guardrail policies, touching the deploy access
 *   roles, and creating IAM users or access keys;
 * - `longtweet-cfn-execution`, the CloudFormation execution policy: the same
 *   services, with IAM limited to the stage's own roles. `cdk bootstrap` can use
 *   it too (`--cloudformation-execution-policies`), instead of
 *   AdministratorAccess.
 *
 * And per GitHub environment (staging, production):
 *
 * - `longtweet-github-deploy-<env>`: assumed only by a GitHub Actions job from
 *   this repository, running the expected workflow file from master in the
 *   matching GitHub environment. It can only assume the two roles below.
 * - `longtweet-cdk-deploy-<env>`: the CDK deploy role for that stage. It can
 *   change only the `LongTweet-<env>` stack (no delete), and can only pass the
 *   execution role below to CloudFormation.
 * - `longtweet-cfn-exec-<env>`: what CloudFormation runs as. It has the
 *   execution policy and the permissions boundary.
 *
 * The app's stage stacks point their CDK synthesizer at these roles (see
 * `deployAccessSynthesizer`), so the CDK bootstrap deploy role and its
 * AdministratorAccess execution role are not used by GitHub Actions at all.
 * Only the bootstrap file publishing role is, to upload the stack's assets to
 * the bootstrap bucket.
 *
 * Production gets its own AWS account: this stack refuses to put the
 * production roles next to another environment's unless `sharedAccount` says
 * that risk is accepted.
 */
import {
  Annotations,
  Aws,
  CfnOutput,
  CliCredentialsStackSynthesizer,
  DefaultStackSynthesizer,
  Duration,
  RemovalPolicy,
  Stack,
} from 'aws-cdk-lib';
import type { StackProps } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';

export const GITHUB_OIDC_URL = 'https://token.actions.githubusercontent.com';
export const GITHUB_OIDC_HOST = 'token.actions.githubusercontent.com';
export const GITHUB_OIDC_AUDIENCE = 'sts.amazonaws.com';
export const DEFAULT_REPOSITORY = 'ricokahler/longtweet.io';

export const PERMISSIONS_BOUNDARY_NAME = 'longtweet-permissions-boundary';
export const CFN_EXECUTION_POLICY_NAME = 'longtweet-cfn-execution';

/** Stages deployed through GitHub Actions with these roles. */
export const DEPLOY_ACCESS_STAGES = ['staging', 'production'] as const;

/** The workflow file allowed to deploy each GitHub environment. */
export const DEFAULT_WORKFLOWS: Readonly<Record<string, string>> = {
  staging: 'deploy-staging.yml',
  production: 'promote-production.yml',
};

export const githubDeployRoleName = (env: string) => `longtweet-github-deploy-${env}`;
export const cdkDeployRoleName = (env: string) => `longtweet-cdk-deploy-${env}`;
export const cfnExecRoleName = (env: string) => `longtweet-cfn-exec-${env}`;

/**
 * Services a Long Tweet stage uses, at deploy time (CloudFormation) and at run
 * time (the API Lambda and CDK's helper Lambdas). Everything else is out of
 * reach for the execution role and for every role in the stack.
 */
export const LONGTWEET_SERVICES = [
  'acm',
  'apigateway',
  'budgets',
  'cloudfront',
  'cloudwatch',
  'dynamodb',
  'kms',
  'lambda',
  'logs',
  'route53',
  's3',
  'sns',
  'ssm',
] as const;

/** The managed policy CDK attaches to its Lambda roles. */
const LAMBDA_BASIC_EXECUTION = 'arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole';

export interface GitHubOidcStackProps extends StackProps {
  /**
   * The repository allowed to deploy, as owner/name.
   * @default 'ricokahler/longtweet.io'
   */
  readonly repository?: string;
  /**
   * GitHub environments that get deploy roles in this account, usually one:
   * deploy this stack in the staging account with ['staging'] and in the
   * production account with ['production'].
   */
  readonly environments: readonly string[];
  /**
   * The workflow file (in .github/workflows, on master) allowed to deploy each
   * environment.
   * @default DEFAULT_WORKFLOWS
   */
  readonly workflows?: Readonly<Record<string, string>>;
  /**
   * Allow the production roles in the same account as another environment's.
   * The guardrails still apply, but both stages then share one account's
   * permissions. Off by default.
   * @default false
   */
  readonly sharedAccount?: boolean;
  /**
   * An AWS account can have only one OIDC provider per URL. If this account
   * already has one for token.actions.githubusercontent.com, pass its ARN.
   * @default a new provider is created
   */
  readonly existingProviderArn?: string;
  /**
   * The CDK bootstrap qualifier, for the file publishing role and bucket.
   * @default 'hnb659fds', the CDK default
   */
  readonly cdkQualifier?: string;
}

export class GitHubOidcStack extends Stack {
  public readonly provider: iam.IOidcProvider;
  public readonly permissionsBoundary: iam.ManagedPolicy;
  public readonly executionPolicy: iam.ManagedPolicy;
  /** GitHub Actions role per environment. */
  public readonly deployRoles: Record<string, iam.Role> = {};
  /** CDK deploy role per environment. */
  public readonly cdkDeployRoles: Record<string, iam.Role> = {};
  /** CloudFormation execution role per environment. */
  public readonly executionRoles: Record<string, iam.Role> = {};

  constructor(scope: Construct, id: string, props: GitHubOidcStackProps) {
    super(scope, id, {
      description:
        'Long Tweet: GitHub Actions deploy access and IAM guardrails (deployed by hand, once per account)',
      // Deployed with the operator's own credentials, before `cdk bootstrap`
      // uses the policies it creates.
      synthesizer: new CliCredentialsStackSynthesizer(),
      ...props,
    });

    const repository = props.repository ?? DEFAULT_REPOSITORY;
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
      throw new Error(`GitHubOidcStack: repository must be owner/name, got "${repository}"`);
    }
    const environments = [...new Set(props.environments)];
    if (environments.length === 0) {
      throw new Error('GitHubOidcStack: give at least one GitHub environment');
    }
    for (const env of environments) {
      // GitHub allows more, but these names end up in role names and claims.
      if (!/^[a-z0-9-]+$/.test(env)) {
        throw new Error(
          `GitHubOidcStack: environment must be lowercase letters, digits or hyphens, got "${env}"`,
        );
      }
    }
    if (environments.includes('production') && environments.length > 1) {
      if (!props.sharedAccount) {
        throw new Error(
          `GitHubOidcStack: production shares this account with ${environments.filter((e) => e !== 'production').join(', ')}. ` +
            'Use a separate AWS account for production, or pass sharedAccount (-c githubOidcSharedAccount=true) to accept that.',
        );
      }
      Annotations.of(this).addWarningV2(
        'longtweet:github-oidc-shared-account',
        'GitHubOidcStack: production shares an account with another environment; a fault in one stage can reach the other.',
      );
    }
    const workflows = { ...DEFAULT_WORKFLOWS, ...props.workflows };
    const qualifier = props.cdkQualifier ?? 'hnb659fds';
    const region = this.region;
    const account = Aws.ACCOUNT_ID;
    const arn = (service: string, resource: string, r = '') =>
      `arn:${Aws.PARTITION}:${service}:${r}:${account}:${resource}`;
    const roleArn = (name: string) => arn('iam', `role/${name}`);
    const policyArn = (name: string) => arn('iam', `policy/${name}`);

    this.provider = props.existingProviderArn
      ? iam.OidcProviderNative.fromOidcProviderArn(
          this,
          'GitHubProvider',
          props.existingProviderArn,
        )
      : new iam.OidcProviderNative(this, 'GitHubProvider', {
          url: GITHUB_OIDC_URL,
          clientIds: [GITHUB_OIDC_AUDIENCE],
          // Deleting the provider would break every role that trusts it,
          // including ones other projects in this account may have added.
          removalPolicy: RemovalPolicy.RETAIN,
        });

    const serviceActions = LONGTWEET_SERVICES.map((service) => `${service}:*`);
    const guardedPolicies = [
      policyArn(PERMISSIONS_BOUNDARY_NAME),
      policyArn(CFN_EXECUTION_POLICY_NAME),
    ];
    const deployAccessRoles = [
      roleArn('longtweet-github-deploy-*'),
      roleArn('longtweet-cdk-deploy-*'),
      roleArn('longtweet-cfn-exec-*'),
    ];

    this.permissionsBoundary = new iam.ManagedPolicy(this, 'PermissionsBoundary', {
      managedPolicyName: PERMISSIONS_BOUNDARY_NAME,
      description:
        'Long Tweet: the most any role in a Long Tweet stage can do, including the CloudFormation execution role',
      statements: [
        new iam.PolicyStatement({
          sid: 'OnlyLongTweetServices',
          actions: [...serviceActions, 'iam:*'],
          resources: ['*'],
        }),
        new iam.PolicyStatement({
          sid: 'NewRolesKeepThisBoundary',
          effect: iam.Effect.DENY,
          actions: ['iam:CreateRole', 'iam:PutRolePermissionsBoundary'],
          resources: ['*'],
          conditions: {
            StringNotEquals: { 'iam:PermissionsBoundary': policyArn(PERMISSIONS_BOUNDARY_NAME) },
          },
        }),
        new iam.PolicyStatement({
          sid: 'NoBoundaryRemoval',
          effect: iam.Effect.DENY,
          actions: ['iam:DeleteRolePermissionsBoundary'],
          resources: ['*'],
        }),
        new iam.PolicyStatement({
          sid: 'NoGuardrailChanges',
          effect: iam.Effect.DENY,
          actions: [
            'iam:CreatePolicyVersion',
            'iam:DeletePolicy',
            'iam:DeletePolicyVersion',
            'iam:SetDefaultPolicyVersion',
            'iam:TagPolicy',
            'iam:UntagPolicy',
          ],
          resources: guardedPolicies,
        }),
        new iam.PolicyStatement({
          sid: 'NoDeployAccessChanges',
          effect: iam.Effect.DENY,
          actions: ['iam:*'],
          resources: [...deployAccessRoles, arn('iam', `oidc-provider/${GITHUB_OIDC_HOST}`)],
        }),
        new iam.PolicyStatement({
          sid: 'NoLongLivedCredentials',
          effect: iam.Effect.DENY,
          actions: [
            'iam:CreateUser',
            'iam:CreateAccessKey',
            'iam:CreateLoginProfile',
            'iam:UpdateLoginProfile',
            'iam:AttachUserPolicy',
            'iam:PutUserPolicy',
          ],
          resources: ['*'],
        }),
      ],
    });

    const stageRoles = roleArn('LongTweet-*');
    this.executionPolicy = new iam.ManagedPolicy(this, 'ExecutionPolicy', {
      managedPolicyName: CFN_EXECUTION_POLICY_NAME,
      description:
        'Long Tweet: what CloudFormation may do when it deploys a Long Tweet stage (use with the permissions boundary)',
      statements: [
        new iam.PolicyStatement({
          sid: 'LongTweetServices',
          actions: serviceActions,
          resources: ['*'],
        }),
        new iam.PolicyStatement({
          sid: 'StageRoles',
          actions: [
            'iam:CreateRole',
            'iam:DeleteRole',
            'iam:GetRole',
            'iam:UpdateRole',
            'iam:UpdateRoleDescription',
            'iam:UpdateAssumeRolePolicy',
            'iam:TagRole',
            'iam:UntagRole',
            'iam:ListRoleTags',
            'iam:PutRolePolicy',
            'iam:GetRolePolicy',
            'iam:DeleteRolePolicy',
            'iam:ListRolePolicies',
            'iam:DetachRolePolicy',
            'iam:ListAttachedRolePolicies',
            'iam:PutRolePermissionsBoundary',
          ],
          resources: [stageRoles],
        }),
        new iam.PolicyStatement({
          sid: 'OnlyLambdaBasicExecution',
          actions: ['iam:AttachRolePolicy'],
          resources: [stageRoles],
          conditions: { ArnEquals: { 'iam:PolicyARN': LAMBDA_BASIC_EXECUTION } },
        }),
        new iam.PolicyStatement({
          sid: 'PassStageRolesToLambda',
          actions: ['iam:PassRole'],
          resources: [stageRoles],
          conditions: { StringEquals: { 'iam:PassedToService': 'lambda.amazonaws.com' } },
        }),
      ],
    });

    const assetsBucket = `arn:${Aws.PARTITION}:s3:::cdk-${qualifier}-assets-${account}-${region}`;
    const filePublishingRole = roleArn(
      `cdk-${qualifier}-file-publishing-role-${account}-${region}`,
    );

    for (const env of environments) {
      const workflow = workflows[env];
      if (!workflow || !/^[A-Za-z0-9_.-]+\.ya?ml$/.test(workflow)) {
        throw new Error(`GitHubOidcStack: no workflow file for environment "${env}"`);
      }
      const stackArn = arn('cloudformation', `stack/LongTweet-${env}/*`, region);

      const executionRole = new iam.Role(this, `ExecutionRole-${env}`, {
        roleName: cfnExecRoleName(env),
        description: `CloudFormation runs as this role to deploy LongTweet-${env}.`,
        assumedBy: new iam.ServicePrincipal('cloudformation.amazonaws.com'),
        managedPolicies: [this.executionPolicy],
        permissionsBoundary: this.permissionsBoundary,
      });

      // Customized OIDC subject (docs/runbook.md, "One-time setup"): the
      // token names the environment and the exact workflow file and branch.
      const subject =
        `repo:${repository}:environment:${env}` +
        `:job_workflow_ref:${repository}/.github/workflows/${workflow}@refs/heads/master`;
      const githubRole = new iam.Role(this, `DeployRole-${env}`, {
        roleName: githubDeployRoleName(env),
        description: `GitHub Actions: ${workflow} on master in the "${env}" environment of ${repository}.`,
        maxSessionDuration: Duration.hours(1),
        assumedBy: new iam.WebIdentityPrincipal(this.provider.oidcProviderArn, {
          StringEquals: {
            [`${GITHUB_OIDC_HOST}:aud`]: GITHUB_OIDC_AUDIENCE,
            [`${GITHUB_OIDC_HOST}:sub`]: subject,
          },
        }),
      });

      const cdkDeployRole = new iam.Role(this, `CdkDeployRole-${env}`, {
        roleName: cdkDeployRoleName(env),
        description: `CDK deploy role for LongTweet-${env} only. Assumed by ${githubDeployRoleName(env)}.`,
        maxSessionDuration: Duration.hours(1),
        assumedBy: new iam.ArnPrincipal(githubRole.roleArn),
        managedPolicies: [
          iam.ManagedPolicy.fromAwsManagedPolicyName('AWSCloudFormationReadOnlyAccess'),
        ],
        inlinePolicies: {
          deploy: new iam.PolicyDocument({
            statements: [
              new iam.PolicyStatement({
                sid: 'ChangeThisStackOnly',
                actions: [
                  'cloudformation:CreateChangeSet',
                  'cloudformation:DeleteChangeSet',
                  'cloudformation:DescribeChangeSet',
                  'cloudformation:ExecuteChangeSet',
                  'cloudformation:CreateStack',
                  'cloudformation:UpdateStack',
                  'cloudformation:RollbackStack',
                  'cloudformation:ContinueUpdateRollback',
                  'cloudformation:CancelUpdateStack',
                ],
                resources: [stackArn],
              }),
              new iam.PolicyStatement({
                sid: 'PassOnlyThisExecutionRole',
                actions: ['iam:PassRole'],
                resources: [executionRole.roleArn],
                conditions: {
                  StringEquals: { 'iam:PassedToService': 'cloudformation.amazonaws.com' },
                },
              }),
              new iam.PolicyStatement({
                sid: 'ReadStagedTemplates',
                actions: ['s3:GetObject*', 's3:GetBucket*', 's3:List*'],
                resources: [assetsBucket, `${assetsBucket}/*`],
              }),
              new iam.PolicyStatement({
                sid: 'DecryptStagedTemplates',
                actions: ['kms:Decrypt', 'kms:DescribeKey'],
                resources: ['*'],
                conditions: { StringEquals: { 'kms:ViaService': `s3.${region}.amazonaws.com` } },
              }),
              new iam.PolicyStatement({
                sid: 'ReadBootstrapVersion',
                actions: ['ssm:GetParameter', 'ssm:GetParameters'],
                resources: [arn('ssm', `parameter/cdk-bootstrap/${qualifier}/version`, region)],
              }),
              new iam.PolicyStatement({
                sid: 'WhoAmI',
                actions: ['sts:GetCallerIdentity'],
                resources: ['*'],
              }),
            ],
          }),
        },
      });

      githubRole.addToPolicy(
        new iam.PolicyStatement({
          sid: 'AssumeStageDeployRoles',
          actions: ['sts:AssumeRole', 'sts:TagSession'],
          resources: [cdkDeployRole.roleArn, filePublishingRole],
        }),
      );

      this.deployRoles[env] = githubRole;
      this.cdkDeployRoles[env] = cdkDeployRole;
      this.executionRoles[env] = executionRole;

      new CfnOutput(this, `DeployRoleArn-${env}`, {
        description: `Set this as the GitHub variable AWS_${env.toUpperCase().replace(/-/g, '_')}_ROLE_ARN`,
        value: githubRole.roleArn,
      });
    }

    new CfnOutput(this, 'BootstrapCommand', {
      description: 'Run once after this stack, so even manual CDK deploys use the guardrails',
      value: `npx cdk bootstrap aws://${account}/${region} --cloudformation-execution-policies ${policyArn(CFN_EXECUTION_POLICY_NAME)} --custom-permissions-boundary ${PERMISSIONS_BOUNDARY_NAME}`,
    });
  }
}

/**
 * The CDK synthesizer for a stage deployed through GitHub Actions: deploys go
 * through that stage's own deploy role and CloudFormation execution role
 * instead of the bootstrap ones. Other stages (personal dev stacks) keep the
 * default bootstrap roles.
 */
export function deployAccessSynthesizer(stage: string): DefaultStackSynthesizer | undefined {
  if (!(DEPLOY_ACCESS_STAGES as readonly string[]).includes(stage)) return undefined;
  return new DefaultStackSynthesizer({
    deployRoleArn: `arn:\${AWS::Partition}:iam::\${AWS::AccountId}:role/${cdkDeployRoleName(stage)}`,
    cloudFormationExecutionRole: `arn:\${AWS::Partition}:iam::\${AWS::AccountId}:role/${cfnExecRoleName(stage)}`,
  });
}

/**
 * Puts the permissions boundary on every IAM role in a stage stack deployed
 * through GitHub Actions. The execution role cannot create a role without it.
 */
export function applyDeployGuardrails(stack: Stack, stage: string): void {
  if (!(DEPLOY_ACCESS_STAGES as readonly string[]).includes(stage)) return;
  iam.PermissionsBoundary.of(stack).apply(
    iam.ManagedPolicy.fromManagedPolicyName(
      stack,
      'PermissionsBoundary',
      PERMISSIONS_BOUNDARY_NAME,
    ),
  );
}

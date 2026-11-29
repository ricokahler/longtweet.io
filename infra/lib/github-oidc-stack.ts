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
 * - `longtweet-cfn-execution-<env>`, the CloudFormation execution policy for
 *   each stage: changes only to that stage's resources, by name or by the
 *   `longtweet:stage` tag (see `executionPolicyStatements`). `cdk bootstrap`
 *   can use it too (`--cloudformation-execution-policies`), instead of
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
  Tags,
} from 'aws-cdk-lib';
import type { StackProps } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';

export const GITHUB_OIDC_URL = 'https://token.actions.githubusercontent.com';
export const GITHUB_OIDC_HOST = 'token.actions.githubusercontent.com';
export const GITHUB_OIDC_AUDIENCE = 'sts.amazonaws.com';
export const DEFAULT_REPOSITORY = 'ricokahler/longtweet.io';

export const PERMISSIONS_BOUNDARY_NAME = 'longtweet-permissions-boundary';
/** Prefix of the per-stage CloudFormation execution policies. */
export const CFN_EXECUTION_POLICY_NAME = 'longtweet-cfn-execution';
export const cfnExecutionPolicyName = (env: string) => `${CFN_EXECUTION_POLICY_NAME}-${env}`;

/** Tag CDK puts on every resource of a stage stack; tag-scoped IAM uses it. */
export const STAGE_TAG_KEY = 'longtweet:stage';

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
  /** CloudFormation execution policy per environment. */
  public readonly executionPolicies: Record<string, iam.ManagedPolicy> = {};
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
      policyArn(`${CFN_EXECUTION_POLICY_NAME}-*`),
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

      const executionPolicy = new iam.ManagedPolicy(this, `ExecutionPolicy-${env}`, {
        managedPolicyName: cfnExecutionPolicyName(env),
        description: `Long Tweet: what CloudFormation may do when it deploys LongTweet-${env} (use with the permissions boundary)`,
        statements: executionPolicyStatements({ env, region, qualifier }),
      });
      this.executionPolicies[env] = executionPolicy;

      const executionRole = new iam.Role(this, `ExecutionRole-${env}`, {
        roleName: cfnExecRoleName(env),
        description: `CloudFormation runs as this role to deploy LongTweet-${env}.`,
        assumedBy: new iam.ServicePrincipal('cloudformation.amazonaws.com'),
        managedPolicies: [executionPolicy],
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
                  // Production has termination protection; the CLI sets it.
                  'cloudformation:UpdateTerminationProtection',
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
      value: `npx cdk bootstrap aws://${account}/${region} --cloudformation-execution-policies ${environments.map((env) => policyArn(cfnExecutionPolicyName(env))).join(',')} --custom-permissions-boundary ${PERMISSIONS_BOUNDARY_NAME}`,
    });
  }
}

export interface ExecutionPolicyOptions {
  readonly env: string;
  readonly region: string;
  readonly qualifier: string;
}

/**
 * What CloudFormation may do when it deploys LongTweet-<env>.
 *
 * Changes are limited to the stage's own resources:
 * - by name, where the name is predictable: CloudFormation names generated
 *   resources `<stack name>-<logical id>-<suffix>` (S3 buckets in lower
 *   case), and Long Tweet names the rest `LongTweet-<env>-...`;
 * - by the `longtweet:stage` tag where the ARN holds a random id but IAM
 *   supports tag conditions (CloudFront distributions, API Gateway APIs).
 *
 * Statements on `*` are only those the services require, each with its
 * reason below. Every one of them is also capped by the permissions boundary,
 * and staging and production live in separate accounts.
 */
export function executionPolicyStatements(options: ExecutionPolicyOptions): iam.PolicyStatement[] {
  const { env, region, qualifier } = options;
  const P = Aws.PARTITION;
  const A = Aws.ACCOUNT_ID;
  const stack = `LongTweet-${env}`;
  const tagged = { StringEquals: { [`aws:ResourceTag/${STAGE_TAG_KEY}`]: env } };
  const taggedRequest = { StringEquals: { [`aws:RequestTag/${STAGE_TAG_KEY}`]: env } };
  // CDK names CloudFront Functions <region><construct path> and shortens
  // long names in the middle, which can cut the stage name, so they are
  // matched on the Long Tweet prefix. CloudFront Functions cannot carry tags.
  const cfFunctions = `arn:${P}:cloudfront::${A}:function/${region}LongTweet*`;
  const stageRoles = `arn:${P}:iam::${A}:role/${stack}-*`;
  const apis = `arn:${P}:apigateway:${region}::/apis`;

  return [
    // Reads of configuration and metadata. Most of these List and Describe
    // calls have no resource-level permissions. No action here reads data:
    // no s3:GetObject, dynamodb:GetItem, logs:GetLogEvents or secrets.
    new iam.PolicyStatement({
      sid: 'ReadConfiguration',
      actions: [
        'acm:DescribeCertificate',
        'acm:ListCertificates',
        'apigateway:GET',
        'cloudfront:Describe*',
        'cloudfront:Get*',
        'cloudfront:List*',
        'cloudwatch:Describe*',
        'cloudwatch:GetDashboard',
        'cloudwatch:List*',
        'dynamodb:Describe*',
        'dynamodb:List*',
        'lambda:GetAccountSettings',
        'lambda:GetLayerVersion',
        'lambda:List*',
        'logs:Describe*',
        'logs:List*',
        'route53:Get*',
        'route53:List*',
        's3:ListAllMyBuckets',
        'sns:List*',
        'ssm:DescribeParameters',
      ],
      resources: ['*'],
    }),
    // Creating something new cannot change anything that exists. These
    // create calls have no resource-level permissions in IAM.
    new iam.PolicyStatement({
      sid: 'CreateNewUntaggable',
      actions: [
        'cloudfront:CreateFunction',
        'cloudfront:CreateOriginAccessControl',
        'cloudfront:CreateResponseHeadersPolicy',
        'route53:CreateHealthCheck',
      ],
      resources: ['*'],
    }),
    // Lambda layers (the site deploy helper's AWS CLI layer) get names from
    // CloudFormation that do not start with the stack name. A layer runs
    // nothing until a function of this stage uses it.
    new iam.PolicyStatement({
      sid: 'LambdaLayers',
      actions: ['lambda:PublishLayerVersion', 'lambda:DeleteLayerVersion'],
      resources: [`arn:${P}:lambda:${region}:${A}:layer:*`],
    }),
    // Origin access controls and response headers policies have random ids
    // and cannot carry tags, so IAM cannot tell whose they are. They only
    // take effect through a distribution, and distributions are tag-scoped.
    new iam.PolicyStatement({
      sid: 'UntaggableCloudFrontParts',
      actions: [
        'cloudfront:UpdateOriginAccessControl',
        'cloudfront:DeleteOriginAccessControl',
        'cloudfront:UpdateResponseHeadersPolicy',
        'cloudfront:DeleteResponseHeadersPolicy',
      ],
      resources: [
        `arn:${P}:cloudfront::${A}:origin-access-control/*`,
        `arn:${P}:cloudfront::${A}:response-headers-policy/*`,
      ],
    }),
    // Route 53 has no tag conditions for health checks or record changes.
    // Records are only written for a stage with a custom domain.
    new iam.PolicyStatement({
      sid: 'Route53',
      actions: [
        'route53:UpdateHealthCheck',
        'route53:DeleteHealthCheck',
        'route53:ChangeTagsForResource',
        'route53:ChangeResourceRecordSets',
      ],
      resources: [`arn:${P}:route53:::healthcheck/*`, `arn:${P}:route53:::hostedzone/*`],
    }),
    // The DynamoDB table uses the AWS managed key, whose ARN is not known
    // here; only DynamoDB may use it on this role's behalf.
    new iam.PolicyStatement({
      sid: 'TableKeyThroughDynamoDb',
      actions: ['kms:DescribeKey', 'kms:CreateGrant', 'kms:Decrypt', 'kms:Encrypt'],
      resources: ['*'],
      conditions: { StringEquals: { 'kms:ViaService': `dynamodb.${region}.amazonaws.com` } },
    }),

    // By name -----------------------------------------------------------
    new iam.PolicyStatement({
      sid: 'StageFunctions',
      actions: ['lambda:*'],
      resources: [`arn:${P}:lambda:${region}:${A}:function:${stack}-*`],
    }),
    new iam.PolicyStatement({
      sid: 'StageBuckets',
      actions: ['s3:*'],
      resources: [
        `arn:${P}:s3:::${stack.toLowerCase()}-*`,
        `arn:${P}:s3:::${stack.toLowerCase()}-*/*`,
      ],
    }),
    // Lambda reads function code from the CDK bootstrap bucket.
    new iam.PolicyStatement({
      sid: 'ReadStagedCode',
      actions: ['s3:GetObject', 's3:GetObjectVersion'],
      resources: [`arn:${P}:s3:::cdk-${qualifier}-assets-${A}-${region}/*`],
    }),
    new iam.PolicyStatement({
      sid: 'StageTables',
      actions: ['dynamodb:*'],
      resources: [
        `arn:${P}:dynamodb:${region}:${A}:table/${stack}-*`,
        `arn:${P}:dynamodb:${region}:${A}:table/${stack}-*/*`,
      ],
    }),
    new iam.PolicyStatement({
      sid: 'StageLogGroups',
      actions: ['logs:*'],
      resources: [
        `arn:${P}:logs:${region}:${A}:log-group:${stack}-*`,
        `arn:${P}:logs:${region}:${A}:log-group:/aws/lambda/${stack}-*`,
      ],
    }),
    new iam.PolicyStatement({
      sid: 'StageTopics',
      actions: ['sns:*'],
      resources: [`arn:${P}:sns:${region}:${A}:${stack}-*`],
    }),
    new iam.PolicyStatement({
      sid: 'StageAlarmsAndDashboard',
      actions: [
        'cloudwatch:PutMetricAlarm',
        'cloudwatch:DeleteAlarms',
        'cloudwatch:EnableAlarmActions',
        'cloudwatch:DisableAlarmActions',
        'cloudwatch:TagResource',
        'cloudwatch:UntagResource',
        'cloudwatch:PutDashboard',
        'cloudwatch:DeleteDashboards',
      ],
      resources: [
        `arn:${P}:cloudwatch:${region}:${A}:alarm:${stack}-*`,
        `arn:${P}:cloudwatch::${A}:dashboard/${stack}`,
      ],
    }),
    new iam.PolicyStatement({
      sid: 'StageBudget',
      actions: ['budgets:*'],
      resources: [`arn:${P}:budgets::${A}:budget/${stack}-*`],
    }),
    new iam.PolicyStatement({
      sid: 'StageParameters',
      actions: [
        'ssm:PutParameter',
        'ssm:DeleteParameter',
        'ssm:GetParameter',
        'ssm:GetParameters',
        'ssm:AddTagsToResource',
        'ssm:RemoveTagsFromResource',
        'ssm:ListTagsForResource',
      ],
      resources: [`arn:${P}:ssm:${region}:${A}:parameter/longtweet/${env}/*`],
    }),
    new iam.PolicyStatement({
      sid: 'ReadBootstrapVersion',
      actions: ['ssm:GetParameter', 'ssm:GetParameters'],
      resources: [`arn:${P}:ssm:${region}:${A}:parameter/cdk-bootstrap/${qualifier}/version`],
    }),
    new iam.PolicyStatement({
      sid: 'StageCloudFrontFunctions',
      actions: [
        'cloudfront:UpdateFunction',
        'cloudfront:PublishFunction',
        'cloudfront:DeleteFunction',
        'cloudfront:TestFunction',
      ],
      resources: [cfFunctions],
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

    // By tag (random ids) -----------------------------------------------
    // Creating a distribution with tags also needs TagResource. With only a
    // request-tag condition, TagResource could also tag an untagged
    // distribution of someone else; a per-stage account has none.
    new iam.PolicyStatement({
      sid: 'CreateTaggedDistribution',
      actions: ['cloudfront:CreateDistribution', 'cloudfront:TagResource'],
      resources: ['*'],
      conditions: taggedRequest,
    }),
    new iam.PolicyStatement({
      sid: 'StageDistribution',
      actions: [
        'cloudfront:UpdateDistribution',
        'cloudfront:DeleteDistribution',
        'cloudfront:TagResource',
        'cloudfront:UntagResource',
        'cloudfront:CreateMonitoringSubscription',
        'cloudfront:DeleteMonitoringSubscription',
      ],
      resources: [`arn:${P}:cloudfront::${A}:distribution/*`],
      conditions: tagged,
    }),
    new iam.PolicyStatement({
      sid: 'CreateTaggedApi',
      actions: ['apigateway:POST'],
      resources: [apis],
      conditions: taggedRequest,
    }),
    new iam.PolicyStatement({
      sid: 'StageApi',
      actions: ['apigateway:PATCH', 'apigateway:PUT', 'apigateway:DELETE'],
      resources: [`${apis}/*`],
      conditions: tagged,
    }),
    // Routes, integrations, stages and deployments of an HTTP API: IAM
    // checks their own tags, and CloudFormation cannot tag routes or
    // integrations. Changing the API itself is tag-scoped above.
    new iam.PolicyStatement({
      sid: 'ApiParts',
      actions: ['apigateway:POST', 'apigateway:PATCH', 'apigateway:PUT', 'apigateway:DELETE'],
      resources: ['routes', 'integrations', 'stages', 'deployments'].flatMap((part) => [
        `${apis}/*/${part}`,
        `${apis}/*/${part}/*`,
      ]),
    }),
    new iam.PolicyStatement({
      sid: 'StageApiTags',
      actions: ['apigateway:POST', 'apigateway:DELETE'],
      resources: [`arn:${P}:apigateway:${region}::/tags/*`],
      conditions: tagged,
    }),
  ];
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
  // The execution policy scopes distributions and APIs by this tag.
  Tags.of(stack).add(STAGE_TAG_KEY, stage);
  iam.PermissionsBoundary.of(stack).apply(
    iam.ManagedPolicy.fromManagedPolicyName(
      stack,
      'PermissionsBoundary',
      PERMISSIONS_BOUNDARY_NAME,
    ),
  );
}

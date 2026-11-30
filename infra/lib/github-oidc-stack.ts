/**
 * GitHub Actions deploy access, with no long-lived AWS keys and no path to
 * administrator access.
 *
 * A small stack, deployed by hand once per AWS account with the deployer's own
 * credentials (see docs/runbook.md, "One-time setup"). It needs no CDK
 * bootstrap, so it can create the policies that bootstrap then uses. Per
 * GitHub environment (staging, production) it creates:
 *
 * - `longtweet-permissions-boundary-<env>`: the boundary every role in that
 *   stage carries, including the CloudFormation execution role. It allows
 *   only the stage's own resources (by name, by ID once pinned, or by the
 *   `longtweet:stage` tag) plus the few list, create and key calls that need
 *   `*`. It denies creating a role without it, removing it, attaching any
 *   managed policy but AWSLambdaBasicExecutionRole or a stage-prefixed one,
 *   editing the guardrail policies, touching the deploy access roles,
 *   creating IAM users or keys, and reading distribution configs (which hold
 *   the origin secret) by anyone but the execution role;
 * - `longtweet-cfn-execution-<env>-<n>`: what CloudFormation may do for that
 *   stage, split so each policy fits IAM's size limit. `cdk bootstrap` can
 *   use them too (`--cloudformation-execution-policies`);
 * - `longtweet-github-deploy-<env>`: assumed only by a GitHub Actions job from
 *   this repository, running the expected workflow file from master in the
 *   matching GitHub environment. It can only assume the next role and the CDK
 *   file publishing role;
 * - `longtweet-cdk-deploy-<env>`: the CDK deploy role. It can change only the
 *   `LongTweet-<env>` stack (no delete) and pass only the next role;
 * - `longtweet-cfn-exec-<env>`: what CloudFormation runs as.
 *
 * Plus, once per account, the GitHub OIDC identity provider.
 *
 * The app's stage stacks point their CDK synthesizer at these roles (see
 * `deployAccessSynthesizer`), so the CDK bootstrap deploy role and its
 * AdministratorAccess execution role are not used by GitHub Actions at all.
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

/** Prefixes of the per-stage guardrail policies. */
export const PERMISSIONS_BOUNDARY_NAME = 'longtweet-permissions-boundary';
export const CFN_EXECUTION_POLICY_NAME = 'longtweet-cfn-execution';
export const permissionsBoundaryName = (env: string) => `${PERMISSIONS_BOUNDARY_NAME}-${env}`;
export const cfnExecutionPolicyName = (env: string, part: number) =>
  `${CFN_EXECUTION_POLICY_NAME}-${env}-${part}`;

/** IAM's limit for one managed policy document, in characters. */
export const MANAGED_POLICY_MAX_CHARS = 6144;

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

/** The managed policy CDK attaches to its Lambda roles. */
const LAMBDA_BASIC_EXECUTION = 'arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole';

/**
 * The ids of a deployed stage's resources whose ARNs hold a random id. Once
 * a stage is pinned, changes to them are allowed for exactly these ids and
 * the tag-scoped and type-wide grants of the first deploy are gone.
 */
export interface StagePins {
  readonly distributionId: string;
  readonly apiId: string;
  /** For example `origin-access-control/E2ABC...` or `cache-policy/<uuid>`. */
  readonly cloudFrontParts: readonly string[];
  readonly healthCheckIds: readonly string[];
}

/** What the deploy access stack knows about one stage. */
export interface StageAccess {
  /**
   * The stage's custom domain, if any. DNS changes are limited to this zone,
   * this record name and A/AAAA records; without it, no DNS changes at all.
   */
  readonly domain?: {
    readonly name: string;
    readonly certificateArn?: string;
    readonly hostedZone?: { readonly id: string };
  };
  /**
   * Unset for the first deploy of a stage (bootstrap mode), which creates the
   * distribution and the API. Set from the deployed stack afterwards (see
   * `pinsFromStackResources` and docs/runbook.md).
   */
  readonly pins?: StagePins;
}

const CLOUDFRONT_PART_TYPES: Readonly<Record<string, string>> = {
  'AWS::CloudFront::OriginAccessControl': 'origin-access-control',
  'AWS::CloudFront::CachePolicy': 'cache-policy',
  'AWS::CloudFront::OriginRequestPolicy': 'origin-request-policy',
  'AWS::CloudFront::ResponseHeadersPolicy': 'response-headers-policy',
};
const SAFE_ID = /^[A-Za-z0-9-]{1,64}$/;

/**
 * Builds a stage's pins from `aws cloudformation describe-stack-resources
 * --stack-name LongTweet-<env>` (the whole JSON output). Refuses output from
 * any other stack, so one stage can never be pinned to another's resources.
 */
export function pinsFromStackResources(env: string, output: unknown): StagePins {
  const list = (output as { StackResources?: unknown }).StackResources;
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error('pinsFromStackResources: expected the output of describe-stack-resources');
  }
  let distributionId: string | undefined;
  let apiId: string | undefined;
  const cloudFrontParts: string[] = [];
  const healthCheckIds: string[] = [];
  for (const item of list as Record<string, unknown>[]) {
    if (item.StackName !== `LongTweet-${env}`) {
      throw new Error(`pinsFromStackResources: resources are not from LongTweet-${env}`);
    }
    const type = String(item.ResourceType);
    const id = String(item.PhysicalResourceId);
    const part = CLOUDFRONT_PART_TYPES[type];
    const wanted =
      part !== undefined ||
      type === 'AWS::CloudFront::Distribution' ||
      type === 'AWS::ApiGatewayV2::Api' ||
      type === 'AWS::Route53::HealthCheck';
    if (!wanted) continue;
    if (!SAFE_ID.test(id)) throw new Error(`pinsFromStackResources: unexpected id for ${type}`);
    if (type === 'AWS::CloudFront::Distribution') distributionId = id;
    else if (type === 'AWS::ApiGatewayV2::Api') apiId = id;
    else if (type === 'AWS::Route53::HealthCheck') healthCheckIds.push(id);
    else if (part !== undefined) cloudFrontParts.push(`${part}/${id}`);
  }
  if (!distributionId || !apiId) {
    throw new Error(`pinsFromStackResources: LongTweet-${env} has no distribution or API yet`);
  }
  return {
    distributionId,
    apiId,
    cloudFrontParts: cloudFrontParts.sort(),
    healthCheckIds: healthCheckIds.sort(),
  };
}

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
  /** Per-stage domain and pinned ids. */
  readonly stages?: Readonly<Record<string, StageAccess>>;
  /**
   * The workflow file (in .github/workflows, on master) allowed to deploy each
   * environment.
   * @default DEFAULT_WORKFLOWS
   */
  readonly workflows?: Readonly<Record<string, string>>;
  /**
   * Allow the production roles in the same account as another environment's.
   * The guardrails still apply, but both stages then share one account.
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
  /** Permissions boundary per environment. */
  public readonly permissionsBoundaries: Record<string, iam.ManagedPolicy> = {};
  /** CloudFormation execution policies per environment. */
  public readonly executionPolicies: Record<string, iam.ManagedPolicy[]> = {};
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
    const roleArn = (name: string) => `arn:${Aws.PARTITION}:iam::${account}:role/${name}`;
    const policyArn = (name: string) => `arn:${Aws.PARTITION}:iam::${account}:policy/${name}`;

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

    const assetsBucket = `arn:${Aws.PARTITION}:s3:::cdk-${qualifier}-assets-${account}-${region}`;
    const filePublishingRole = roleArn(
      `cdk-${qualifier}-file-publishing-role-${account}-${region}`,
    );
    const bootstrapCommands: string[] = [];

    for (const env of environments) {
      const workflow = workflows[env];
      if (!workflow || !/^[A-Za-z0-9_.-]+\.ya?ml$/.test(workflow)) {
        throw new Error(`GitHubOidcStack: no workflow file for environment "${env}"`);
      }
      const access = props.stages?.[env] ?? {};
      const scope = stageScope({ env, region, qualifier, access });

      const boundary = new iam.ManagedPolicy(this, `PermissionsBoundary-${env}`, {
        managedPolicyName: permissionsBoundaryName(env),
        description: `Long Tweet: the most any role in LongTweet-${env} can do, including the CloudFormation execution role`,
        document: new iam.PolicyDocument({ statements: boundaryStatements(scope) }),
      });
      this.permissionsBoundaries[env] = boundary;

      const policies = executionPolicyParts(scope).map(
        (statements, index) =>
          new iam.ManagedPolicy(this, `ExecutionPolicy-${env}-${index + 1}`, {
            managedPolicyName: cfnExecutionPolicyName(env, index + 1),
            description: `Long Tweet: what CloudFormation may do when it deploys LongTweet-${env} (part ${index + 1})`,
            document: new iam.PolicyDocument({ statements }),
          }),
      );
      this.executionPolicies[env] = policies;

      const executionRole = new iam.Role(this, `ExecutionRole-${env}`, {
        roleName: cfnExecRoleName(env),
        description: `CloudFormation runs as this role to deploy LongTweet-${env}.`,
        assumedBy: new iam.ServicePrincipal('cloudformation.amazonaws.com'),
        managedPolicies: policies,
        permissionsBoundary: boundary,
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

      const stackArn = `arn:${Aws.PARTITION}:cloudformation:${region}:${account}:stack/LongTweet-${env}/*`;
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
                sid: 'NoResourceImports',
                effect: iam.Effect.DENY,
                actions: ['cloudformation:CreateChangeSet'],
                resources: ['*'],
                conditions: { Null: { 'cloudformation:ImportResourceTypes': 'false' } },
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
                resources: [
                  `arn:${Aws.PARTITION}:ssm:${region}:${account}:parameter/cdk-bootstrap/${qualifier}/version`,
                ],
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
      bootstrapCommands.push(
        `npx cdk bootstrap aws://${account}/${region} --cloudformation-execution-policies ${policies
          .map((_, index) => policyArn(cfnExecutionPolicyName(env, index + 1)))
          .join(',')} --custom-permissions-boundary ${permissionsBoundaryName(env)}`,
      );
    }

    new CfnOutput(this, 'BootstrapCommand', {
      description: 'Run once after this stack, so even manual CDK deploys use the guardrails',
      value: bootstrapCommands.join(' && '),
    });
  }
}

/** ARNs and conditions that describe one stage's resources. */
export interface StageScope {
  readonly env: string;
  readonly region: string;
  readonly access: StageAccess;
  readonly pinned: boolean;
  readonly execRoleArn: string;
  /** Everything matched by a name CloudFormation or the app gives it. */
  readonly named: readonly string[];
  readonly roles: string;
  readonly managedPolicies: string;
  readonly assets: string;
  readonly cloudFrontFunctions: readonly string[];
  /** Exact ARNs when pinned, otherwise every part of these types. */
  readonly cloudFrontParts: readonly string[];
  readonly cloudFrontPartTypes: readonly string[];
  readonly healthChecks: readonly string[];
  readonly secrets: readonly string[];
  readonly ownerResources: readonly [cluster: string, queues: string];
  readonly ownerFinalSnapshot?: string;
  readonly ownerFunctions: string;
  /** Exact ARN when pinned, otherwise every distribution (tag-conditioned). */
  readonly distribution: string;
  readonly apiCollection: string;
  readonly apis: readonly string[];
  readonly apiTags: string;
  readonly tagged: Record<string, Record<string, string>>;
  readonly taggedRequest: Record<string, Record<string, string>>;
}

export function stageScope(options: {
  env: string;
  region: string;
  qualifier: string;
  access: StageAccess;
}): StageScope {
  const { env, region, qualifier, access } = options;
  const P = Aws.PARTITION;
  const A = Aws.ACCOUNT_ID;
  const stack = `LongTweet-${env}`;
  const lower = stack.toLowerCase();
  const cf = `arn:${P}:cloudfront::${A}:`;
  const apiCollection = `arn:${P}:apigateway:${region}::/apis`;
  const pins = access.pins;
  const partTypes = Object.values(CLOUDFRONT_PART_TYPES).map((type) => `${cf}${type}/*`);
  return {
    env,
    region,
    access,
    pinned: pins !== undefined,
    execRoleArn: `arn:${P}:iam::${A}:role/${cfnExecRoleName(env)}`,
    // CloudFormation names generated resources <stack name>-<logical id>-<id>
    // (S3 buckets in lower case); the app names the rest LongTweet-<env>-...
    named: [
      `arn:${P}:lambda:${region}:${A}:function:${stack}-*`,
      // The site deploy helper's layers, named after their logical ids.
      `arn:${P}:lambda:${region}:${A}:layer:*AwsCliLayer*`,
      // One pattern for the bucket and its objects: * also matches "/".
      `arn:${P}:s3:::${lower}-*`,
      `arn:${P}:dynamodb:${region}:${A}:table/${stack}-*`,
      `arn:${P}:logs:${region}:${A}:log-group:${stack}-*`,
      `arn:${P}:logs:${region}:${A}:log-group:/aws/lambda/${stack}-*`,
      `arn:${P}:sns:${region}:${A}:${stack}-*`,
      `arn:${P}:events:${region}:${A}:rule/${stack}-*`,
      `arn:${P}:cloudwatch:${region}:${A}:alarm:${stack}-*`,
      `arn:${P}:cloudwatch::${A}:dashboard/${stack}`,
      `arn:${P}:budgets::${A}:budget/${stack}-*`,
      `arn:${P}:ssm:${region}:${A}:parameter/longtweet/${env}/*`,
      `arn:${P}:ssm:${region}:${A}:parameter/cdk-bootstrap/${qualifier}/version`,
    ],
    roles: `arn:${P}:iam::${A}:role/${stack}-*`,
    managedPolicies: `arn:${P}:iam::${A}:policy/${stack}-*`,
    assets: `arn:${P}:s3:::cdk-${qualifier}-assets-${A}-${region}`,
    // CDK names CloudFront Functions <region><construct path>, and cuts long
    // names in the middle, which keeps the start of the stage name. The
    // tests check these patterns against the real stack.
    cloudFrontFunctions: [
      `${cf}function/${region}LongTweet${env}*`,
      `${cf}function/${region}LongTweet-${env.slice(0, 6)}*`,
    ],
    cloudFrontParts: pins ? pins.cloudFrontParts.map((part) => `${cf}${part}`) : partTypes,
    cloudFrontPartTypes: partTypes,
    healthChecks: pins
      ? pins.healthCheckIds.map((id) => `arn:${P}:route53:::healthcheck/${id}`)
      : [`arn:${P}:route53:::healthcheck/*`],
    // CloudFormation names secrets after their logical ids or gives them the
    // stack prefix. The execution policy also requires the stage tag.
    secrets: ['OriginSecret*', 'StateSecret*', `${stack}-*`].map(
      (name) => `arn:${P}:secretsmanager:${region}:${A}:secret:${name}`,
    ),
    ownerResources: [
      `arn:${P}:rds:${region}:${A}:*:${lower}-owner*`,
      `arn:${P}:sqs:${region}:${A}:${stack}-owner-*`,
    ],
    ownerFinalSnapshot:
      env === 'production'
        ? // CloudFormation adds "snapshot-" before the cluster's logical ID.
          `arn:${P}:rds:${region}:${A}:cluster-snapshot:${lower}-snapshot-ownerdatabase*`
        : undefined,
    ownerFunctions: `arn:${P}:lambda:${region}:${A}:function:${stack}-Owner*`,
    distribution: `${cf}distribution/${pins ? pins.distributionId : '*'}`,
    apiCollection,
    apis: pins
      ? [`${apiCollection}/${pins.apiId}`, `${apiCollection}/${pins.apiId}/*`]
      : [`${apiCollection}/*`],
    apiTags: `arn:${P}:apigateway:${region}::/tags/*${pins ? `${pins.apiId}*` : ''}`,
    tagged: { StringEquals: { [`aws:ResourceTag/${STAGE_TAG_KEY}`]: env } },
    taggedRequest: { StringEquals: { [`aws:RequestTag/${STAGE_TAG_KEY}`]: env } },
  };
}

const statement = (props: iam.PolicyStatementProps) => new iam.PolicyStatement(props);

/**
 * Calls that IAM cannot scope to a resource: creates of brand new things
 * (a create cannot change anything that already exists), the random string
 * for a new secret, and the log group listing CloudFormation does. Nothing
 * here reads data, a secret or a distribution's configuration.
 */
const LIST_AND_CREATE = [
  'cloudfront:CreateCachePolicy',
  'cloudfront:CreateFunction',
  'cloudfront:CreateOriginAccessControl',
  'cloudfront:CreateOriginRequestPolicy',
  'cloudfront:CreateResponseHeadersPolicy',
  'logs:DescribeLogGroups',
  'route53:CreateHealthCheck',
  'secretsmanager:GetRandomPassword',
];

const API_METHODS = [
  'apigateway:GET',
  'apigateway:POST',
  'apigateway:PATCH',
  'apigateway:PUT',
  'apigateway:DELETE',
];

/**
 * What CloudFormation may do when it deploys LongTweet-<env>, split so
 * each policy fits IAM's 6,144-character limit.
 *
 * Pinned (the steady state): every change is to a resource of this stage, by
 * name or by exact id. The only statements on `*` are LIST_AND_CREATE and the
 * DynamoDB key used through DynamoDB. Reading the configuration of the
 * untaggable CloudFront parts stays open to their four types, because
 * CloudFormation reads a part right after creating it, before its id can be
 * pinned; those hold no secrets.
 *
 * Bootstrap (no pins: the first deploy of a stage, and any deploy that adds
 * or replaces the distribution, the API, a distribution part or a health
 * check): those are scoped by the `longtweet:stage` tag or by type, because
 * their ids do not exist yet. Pin again afterwards.
 */
export function executionPolicyParts(scope: StageScope): iam.PolicyStatement[][] {
  const partOne = [
    statement({ sid: 'ListAndCreate', actions: LIST_AND_CREATE, resources: ['*'] }),
    // The table uses the AWS managed key, whose ARN is not known here; only
    // DynamoDB may use it on this role's behalf.
    statement({
      sid: 'TableKeyThroughDynamoDb',
      actions: ['kms:DescribeKey', 'kms:CreateGrant', 'kms:Decrypt', 'kms:Encrypt'],
      resources: ['*'],
      conditions: {
        StringEquals: { 'kms:ViaService': `dynamodb.${scope.region}.amazonaws.com` },
      },
    }),
    statement({
      sid: 'StageByName',
      actions: [
        'lambda:*',
        's3:*',
        'dynamodb:*',
        'logs:*',
        'sns:*',
        'events:*',
        'budgets:*',
        'cloudwatch:PutMetricAlarm',
        'cloudwatch:DeleteAlarms',
        'cloudwatch:DescribeAlarms',
        'cloudwatch:EnableAlarmActions',
        'cloudwatch:DisableAlarmActions',
        'cloudwatch:TagResource',
        'cloudwatch:UntagResource',
        'cloudwatch:ListTagsForResource',
        'cloudwatch:PutDashboard',
        'cloudwatch:GetDashboard',
        'cloudwatch:DeleteDashboards',
        'ssm:PutParameter',
        'ssm:DeleteParameter',
        'ssm:GetParameters',
        'ssm:AddTagsToResource',
        'ssm:RemoveTagsFromResource',
        'ssm:ListTagsForResource',
      ],
      resources: [...scope.named],
    }),
    // Lambda reads function code and the layer zip from the bootstrap bucket.
    statement({
      sid: 'ReadStagedCode',
      actions: ['s3:GetObject', 's3:GetObjectVersion'],
      resources: [`${scope.assets}/*`],
    }),
    statement({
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
      resources: [scope.roles],
    }),
    // No iam:AttachRolePolicy: the stage's roles carry inline policies only.
    statement({
      sid: 'PassStageRolesToLambda',
      actions: ['iam:PassRole'],
      resources: [scope.roles],
      conditions: { StringEquals: { 'iam:PassedToService': 'lambda.amazonaws.com' } },
    }),
  ];

  const distributionActions = [
    'cloudfront:GetDistribution',
    'cloudfront:GetDistributionConfig',
    'cloudfront:UpdateDistribution',
    'cloudfront:DeleteDistribution',
    'cloudfront:TagResource',
    'cloudfront:UntagResource',
    'cloudfront:ListTagsForResource',
    'cloudfront:CreateMonitoringSubscription',
    'cloudfront:DeleteMonitoringSubscription',
    'cloudfront:GetMonitoringSubscription',
  ];
  const partTwo = [
    statement({
      sid: 'StageCloudFrontFunctions',
      actions: [
        'cloudfront:DescribeFunction',
        'cloudfront:GetFunction',
        'cloudfront:UpdateFunction',
        'cloudfront:PublishFunction',
        'cloudfront:DeleteFunction',
        'cloudfront:TagResource',
        'cloudfront:UntagResource',
        'cloudfront:ListTagsForResource',
      ],
      resources: [...scope.cloudFrontFunctions],
    }),
    readCloudFrontParts(scope),
    statement({
      sid: 'StageCloudFrontParts',
      actions: [
        'cloudfront:UpdateOriginAccessControl',
        'cloudfront:DeleteOriginAccessControl',
        'cloudfront:UpdateCachePolicy',
        'cloudfront:DeleteCachePolicy',
        'cloudfront:UpdateOriginRequestPolicy',
        'cloudfront:DeleteOriginRequestPolicy',
        'cloudfront:UpdateResponseHeadersPolicy',
        'cloudfront:DeleteResponseHeadersPolicy',
      ],
      resources: [...scope.cloudFrontParts],
    }),
    // The stage's secrets, by name and by the stage tag. CloudFormation
    // resolves the origin secret into the distribution's origin header, so
    // the execution role reads it.
    statement({
      sid: 'CreateStageSecrets',
      actions: ['secretsmanager:CreateSecret', 'secretsmanager:TagResource'],
      resources: [...scope.secrets],
      conditions: scope.taggedRequest,
    }),
    statement({
      sid: 'StageSecrets',
      actions: [
        'secretsmanager:DescribeSecret',
        'secretsmanager:GetSecretValue',
        'secretsmanager:PutSecretValue',
        'secretsmanager:UpdateSecret',
        'secretsmanager:DeleteSecret',
        'secretsmanager:UntagResource',
      ],
      resources: [...scope.secrets],
      conditions: scope.tagged,
    }),
    ...(scope.healthChecks.length > 0
      ? [
          statement({
            sid: 'StageHealthChecks',
            actions: [
              'route53:GetHealthCheck',
              'route53:UpdateHealthCheck',
              'route53:DeleteHealthCheck',
              'route53:ChangeTagsForResource',
              'route53:ListTagsForResource',
            ],
            resources: [...scope.healthChecks],
          }),
        ]
      : []),
    ...dnsStatements(scope),
    ...(scope.pinned
      ? [
          statement({
            sid: 'StageDistribution',
            actions: distributionActions,
            resources: [scope.distribution],
          }),
          statement({ sid: 'StageApi', actions: API_METHODS, resources: [...scope.apis] }),
          statement({
            sid: 'StageApiTags',
            actions: ['apigateway:POST', 'apigateway:DELETE'],
            resources: [scope.apiTags],
          }),
        ]
      : [
          // Bootstrap only. Creating a distribution with tags needs
          // TagResource, which IAM can only condition on the request's
          // tags. Pinning removes these grants.
          statement({
            sid: 'CreateTaggedDistribution',
            actions: ['cloudfront:CreateDistribution', 'cloudfront:TagResource'],
            resources: ['*'],
            conditions: scope.taggedRequest,
          }),
          statement({
            sid: 'StageDistribution',
            actions: distributionActions,
            resources: [scope.distribution],
            conditions: scope.tagged,
          }),
          statement({
            sid: 'CreateTaggedApi',
            actions: ['apigateway:POST'],
            resources: [scope.apiCollection, scope.apiTags],
            conditions: scope.taggedRequest,
          }),
          statement({
            sid: 'StageApi',
            actions: ['apigateway:GET', 'apigateway:PATCH', 'apigateway:PUT', 'apigateway:DELETE'],
            resources: [...scope.apis],
            conditions: scope.tagged,
          }),
          // Routes, integrations, stages and deployments cannot carry tags
          // in CloudFormation, and IAM checks their own tags.
          statement({ sid: 'ApiParts', actions: API_METHODS, resources: apiPartsOf(scope) }),
        ]),
  ];
  return [partOne, partTwo, ownerExecution(scope)];
}

/**
 * Origin access controls and cache, origin request and response headers
 * policies have random ids and cannot carry tags. Reading one (no secrets in
 * them) is open to the four types, because CloudFormation reads a new one
 * before its id can be pinned; changing one is not.
 */
/** The CloudFormation execution role is the only role that provisions owner infrastructure. */
function ownerExecution(scope: StageScope): iam.PolicyStatement[] {
  const region = { 'aws:RequestedRegion': scope.region };
  const serviceRole = `arn:${Aws.PARTITION}:iam::${Aws.ACCOUNT_ID}:role/aws-service-role/rds.amazonaws.com/AWSServiceRoleForRDS`;
  return [
    statement({
      actions: [
        'rds:CreateDBCluster',
        'rds:ModifyDBCluster',
        'rds:CreateDBInstance',
        'rds:ModifyDBInstance',
        'rds:DeleteDBInstance',
        'rds:CreateDBSubnetGroup',
        'rds:ModifyDBSubnetGroup',
        'rds:DeleteDBSubnetGroup',
        'rds:AddTagsToResource',
        'rds:RemoveTagsFromResource',
        'rds:ListTagsForResource',
        'rds:EnableHttpEndpoint',
        'rds:DisableHttpEndpoint',
      ],
      resources: [scope.ownerResources[0]],
    }),
    statement({
      actions: ['rds:DeleteDBCluster'],
      resources: [
        scope.ownerResources[0],
        ...(scope.ownerFinalSnapshot ? [scope.ownerFinalSnapshot] : []),
      ],
    }),
    statement({
      actions: [
        'sqs:CreateQueue',
        'sqs:DeleteQueue',
        'sqs:TagQueue',
        'sqs:UntagQueue',
        'sqs:GetQueueAttributes',
        'sqs:SetQueueAttributes',
        'sqs:GetQueueUrl',
        'sqs:ListQueueTags',
      ],
      resources: [scope.ownerResources[1]],
    }),
    statement({
      actions: [
        'ec2:DescribeAvailabilityZones',
        'ec2:DescribeVpcs',
        'ec2:DescribeVpcAttribute',
        'ec2:DescribeSubnets',
        'ec2:DescribeRouteTables',
        'ec2:DescribeSecurityGroups',
        'ec2:DescribeSecurityGroupRules',
        'ec2:DescribeTags',
        'rds:DescribeDBClusters',
        'rds:DescribeDBInstances',
        'rds:DescribeDBSubnetGroups',
        'rds:DescribeDBEngineVersions',
        'rds:DescribePendingMaintenanceActions',
      ],
      resources: ['*'],
      conditions: { StringEquals: region },
    }),
    statement({
      actions: [
        'ec2:CreateVpc',
        'ec2:CreateSubnet',
        'ec2:CreateRouteTable',
        'ec2:CreateSecurityGroup',
      ],
      resources: ['vpc', 'subnet', 'route-table', 'security-group'].map(
        (type) => `arn:${Aws.PARTITION}:ec2:${scope.region}:${Aws.ACCOUNT_ID}:${type}/*`,
      ),
      conditions: { StringEquals: { ...region, ...scope.taggedRequest.StringEquals } },
    }),
    statement({
      // These requests authorize use of an existing VPC as well as
      // creation of the new, separately tagged resource.
      actions: ['ec2:CreateSubnet', 'ec2:CreateRouteTable', 'ec2:CreateSecurityGroup'],
      resources: [`arn:${Aws.PARTITION}:ec2:${scope.region}:${Aws.ACCOUNT_ID}:vpc/*`],
      conditions: { StringEquals: { ...region, ...scope.tagged.StringEquals } },
    }),
    statement({
      actions: ['ec2:CreateTags'],
      resources: ['vpc', 'subnet', 'route-table', 'security-group'].map(
        (type) => `arn:${Aws.PARTITION}:ec2:${scope.region}:${Aws.ACCOUNT_ID}:${type}/*`,
      ),
      conditions: {
        StringEquals: {
          ...region,
          ...scope.taggedRequest.StringEquals,
          'ec2:CreateAction': [
            'CreateVpc',
            'CreateSubnet',
            'CreateRouteTable',
            'CreateSecurityGroup',
          ],
        },
      },
    }),
    statement({
      actions: [
        'ec2:DeleteVpc',
        'ec2:ModifyVpcAttribute',
        'ec2:DeleteSubnet',
        'ec2:ModifySubnetAttribute',
        'ec2:DeleteRouteTable',
        'ec2:AssociateRouteTable',
        'ec2:DisassociateRouteTable',
        'ec2:ReplaceRouteTableAssociation',
        'ec2:DeleteSecurityGroup',
        'ec2:AuthorizeSecurityGroupEgress',
        'ec2:RevokeSecurityGroupEgress',
        'ec2:CreateTags',
        'ec2:DeleteTags',
      ],
      resources: ['*'],
      conditions: { StringEquals: { ...region, ...scope.tagged.StringEquals } },
    }),
    statement({
      actions: [
        'lambda:CreateEventSourceMapping',
        'lambda:UpdateEventSourceMapping',
        'lambda:DeleteEventSourceMapping',
        'lambda:GetEventSourceMapping',
      ],
      resources: ['*'],
      conditions: { ArnLike: { 'lambda:FunctionArn': scope.ownerFunctions } },
    }),
    statement({
      actions: ['lambda:TagResource', 'lambda:UntagResource', 'lambda:ListTags'],
      resources: [
        `arn:${Aws.PARTITION}:lambda:${scope.region}:${Aws.ACCOUNT_ID}:event-source-mapping:*`,
      ],
      conditions: { StringEquals: scope.tagged.StringEquals },
    }),
    statement({
      actions: ['lambda:TagResource'],
      resources: [
        `arn:${Aws.PARTITION}:lambda:${scope.region}:${Aws.ACCOUNT_ID}:event-source-mapping:*`,
      ],
      conditions: {
        StringEquals: scope.taggedRequest.StringEquals,
        Null: { [`aws:ResourceTag/${STAGE_TAG_KEY}`]: 'true' },
      },
    }),
    statement({
      actions: ['iam:CreateServiceLinkedRole'],
      resources: [serviceRole],
      conditions: { StringEquals: { 'iam:AWSServiceName': 'rds.amazonaws.com' } },
    }),
    statement({
      actions: ['kms:DescribeKey', 'kms:CreateGrant', 'kms:Decrypt', 'kms:Encrypt'],
      resources: ['*'],
      conditions: { StringEquals: { 'kms:ViaService': `rds.${scope.region}.amazonaws.com` } },
    }),
  ];
}

function readCloudFrontParts(scope: StageScope, includeSid = true): iam.PolicyStatement {
  return statement({
    ...(includeSid ? { sid: 'ReadCloudFrontParts' } : {}),
    actions: [
      'cloudfront:GetOriginAccessControl',
      'cloudfront:GetCachePolicy',
      'cloudfront:GetOriginRequestPolicy',
      'cloudfront:GetResponseHeadersPolicy',
    ],
    resources: [...scope.cloudFrontPartTypes],
  });
}

function apiPartsOf(scope: StageScope): string[] {
  return ['routes', 'integrations', 'stages', 'deployments'].map(
    (part) => `${scope.apiCollection}/*/${part}*`,
  );
}

/** DNS for a custom domain: one zone, one record name, A and AAAA only. */
function dnsStatements(scope: StageScope, includeSid = true): iam.PolicyStatement[] {
  const domain = scope.access.domain;
  const P = Aws.PARTITION;
  const out: iam.PolicyStatement[] = [];
  if (domain?.certificateArn) {
    out.push(
      statement({
        ...(includeSid ? { sid: 'StageCertificate' } : {}),
        actions: ['acm:DescribeCertificate'],
        resources: [domain.certificateArn],
      }),
    );
  }
  if (domain?.hostedZone) {
    const zone = `arn:${P}:route53:::hostedzone/${domain.hostedZone.id}`;
    out.push(
      statement({
        ...(includeSid ? { sid: 'StageDnsRecords' } : {}),
        actions: ['route53:ChangeResourceRecordSets'],
        resources: [zone],
        conditions: {
          'ForAllValues:StringEquals': {
            'route53:ChangeResourceRecordSetsNormalizedRecordNames': [
              domain.name.toLowerCase().replace(/\.$/, ''),
            ],
            'route53:ChangeResourceRecordSetsRecordTypes': ['A', 'AAAA'],
          },
        },
      }),
      statement({
        ...(includeSid ? { sid: 'StageDnsRead' } : {}),
        actions: ['route53:GetHostedZone', 'route53:ListResourceRecordSets', 'route53:GetChange'],
        resources: [zone, `arn:${P}:route53:::change/*`],
      }),
    );
  }
  return out;
}

/**
 * The permissions boundary for one stage: the ceiling for every role in it,
 * the execution role included. It allows the stage's own resources and the
 * calls that need `*` (LIST_AND_CREATE, service keys through their service),
 * and denies the ways out: a role without this boundary, a managed policy
 * that is not the Lambda logging one or named for this stage, changes to the
 * guardrails or the deploy roles, long-lived credentials, and reading a
 * distribution's configuration (it holds the origin secret) by any role but
 * the execution role. Optional statement IDs are omitted to keep room under
 * IAM's managed policy character limit.
 */
export function boundaryStatements(scope: StageScope): iam.PolicyStatement[] {
  const P = Aws.PARTITION;
  const A = Aws.ACCOUNT_ID;
  const boundaryArn = `arn:${P}:iam::${A}:policy/${permissionsBoundaryName(scope.env)}`;
  return [
    statement({
      actions: ['*'],
      resources: [
        ...scope.named,
        scope.roles,
        scope.managedPolicies,
        ...scope.cloudFrontFunctions,
        ...scope.cloudFrontParts,
        ...scope.healthChecks,
        ...scope.secrets,
        ...scope.ownerResources,
        ...(scope.pinned ? [scope.distribution, ...scope.apis, scope.apiTags] : apiPartsOf(scope)),
      ],
    }),
    ...(scope.pinned
      ? []
      : [
          // Bootstrap only: the distribution and the API before their ids
          // are pinned.
          statement({
            actions: ['cloudfront:*', 'apigateway:*'],
            resources: ['*'],
            conditions: scope.tagged,
          }),
          statement({
            actions: ['cloudfront:CreateDistribution', 'cloudfront:TagResource', 'apigateway:POST'],
            resources: ['*'],
            conditions: scope.taggedRequest,
          }),
        ]),
    // GetMetricData has no resource-level scope. The API policy selects
    // us-east-1 and the dashboard queries the configured distribution.
    statement({
      actions: [...LIST_AND_CREATE, 'cloudwatch:GetMetricData'],
      resources: ['*'],
    }),
    ...(scope.pinned ? [readCloudFrontParts(scope, false)] : []),
    // The API policy grants one view in us-east-1 when cost is enabled.
    statement({
      actions: ['ce:GetCostAndUsage'],
      resources: [`arn:${P}:billing::${A}:billingview/*`],
    }),
    // The execution role's identity policy scopes the owner provisioning
    // actions. Application roles cannot use this boundary statement.
    statement({
      actions: ['ec2:*', 'iam:CreateServiceLinkedRole', 'lambda:*', 'rds:*', 'sqs:*'],
      resources: ['*'],
      conditions: { ArnEquals: { 'aws:PrincipalArn': scope.execRoleArn } },
    }),
    // The site deploy helper and Lambda read build output from the CDK
    // bootstrap bucket.
    statement({
      actions: ['s3:GetObject*', 's3:GetBucket*', 's3:List*'],
      resources: [scope.assets, `${scope.assets}/*`],
    }),
    // The DynamoDB key (the table) and the SSM key (the X keys), only
    // through those services.
    statement({
      actions: ['kms:DescribeKey', 'kms:CreateGrant', 'kms:Decrypt', 'kms:Encrypt'],
      resources: ['*'],
      conditions: {
        StringEquals: {
          'kms:ViaService': [
            `dynamodb.${scope.region}.amazonaws.com`,
            `ssm.${scope.region}.amazonaws.com`,
            `rds.${scope.region}.amazonaws.com`,
          ],
        },
      },
    }),
    ...dnsStatements(scope, false),

    // Denies -------------------------------------------------------------
    statement({
      effect: iam.Effect.DENY,
      actions: ['iam:CreateRole', 'iam:PutRolePermissionsBoundary'],
      resources: ['*'],
      conditions: { StringNotEquals: { 'iam:PermissionsBoundary': boundaryArn } },
    }),
    statement({
      effect: iam.Effect.DENY,
      actions: ['iam:DeleteRolePermissionsBoundary'],
      resources: ['*'],
    }),
    // No AdministratorAccess or any other broad managed policy: only the
    // Lambda logging policy CDK uses, or a policy named for this stage.
    statement({
      effect: iam.Effect.DENY,
      actions: ['iam:AttachRolePolicy'],
      resources: ['*'],
      conditions: {
        ArnNotLike: { 'iam:PolicyARN': [LAMBDA_BASIC_EXECUTION, scope.managedPolicies] },
      },
    }),
    statement({
      effect: iam.Effect.DENY,
      actions: [
        'iam:CreatePolicyVersion',
        'iam:DeletePolicy',
        'iam:DeletePolicyVersion',
        'iam:SetDefaultPolicyVersion',
        'iam:TagPolicy',
        'iam:UntagPolicy',
      ],
      resources: [`arn:${P}:iam::${A}:policy/longtweet-*`],
    }),
    statement({
      effect: iam.Effect.DENY,
      actions: ['iam:*'],
      resources: [
        `arn:${P}:iam::${A}:role/longtweet-*`,
        `arn:${P}:iam::${A}:oidc-provider/${GITHUB_OIDC_HOST}`,
      ],
    }),
    statement({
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
    // A distribution's configuration includes the origin custom header,
    // which is the origin secret. Only the execution role, which deploys
    // the distribution, may read it.
    statement({
      effect: iam.Effect.DENY,
      actions: [
        'cloudfront:GetDistribution',
        'cloudfront:GetDistributionConfig',
        'cloudfront:ListDistributions*',
      ],
      resources: ['*'],
      conditions: { ArnNotEquals: { 'aws:PrincipalArn': scope.execRoleArn } },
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
 * Puts the stage's permissions boundary on every IAM role in a stage stack
 * deployed through GitHub Actions (the execution role cannot create a role
 * without it), and the stage tag on every resource.
 */
export function applyDeployGuardrails(stack: Stack, stage: string): void {
  if (!(DEPLOY_ACCESS_STAGES as readonly string[]).includes(stage)) return;
  // The execution policy and the boundary scope tagged resources by this.
  Tags.of(stack).add(STAGE_TAG_KEY, stage);
  iam.PermissionsBoundary.of(stack).apply(
    iam.ManagedPolicy.fromManagedPolicyName(
      stack,
      'PermissionsBoundary',
      permissionsBoundaryName(stage),
    ),
  );
}

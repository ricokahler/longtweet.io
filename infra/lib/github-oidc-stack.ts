/**
 * GitHub Actions deploy access, with no long-lived AWS keys.
 *
 * A small stack, deployed once per AWS account by hand (see docs/runbook.md,
 * "One-time setup"). It creates:
 * - the IAM OIDC identity provider for GitHub Actions
 *   (token.actions.githubusercontent.com), unless the account already has one;
 * - one deploy role per GitHub environment (staging, production).
 *
 * A role can only be assumed by a GitHub Actions job from this repository that
 * runs in the matching GitHub environment: the token's `sub` claim must be
 * exactly repo:<owner>/<repo>:environment:<name>. Pull requests, other
 * branches without the environment, forks and other repositories get a
 * different `sub` and are refused.
 *
 * The role itself can do one thing: assume the CDK bootstrap roles
 * (deploy, file publishing, image publishing, lookup) in this account. All real
 * permissions come from those roles, which `cdk bootstrap` created and which
 * CloudFormation uses to deploy. That keeps this policy short and reviewable.
 *
 * The bootstrap roles can deploy any stack in the account. So if staging and
 * production share an account, the staging role could change production and
 * skip the production approval. Production therefore gets its own AWS account:
 * this stack refuses to put the production role next to another environment's
 * role unless `sharedAccount` says that risk is accepted.
 */
import { Annotations, Aws, CfnOutput, Duration, RemovalPolicy, Stack } from 'aws-cdk-lib';
import type { StackProps } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';

export const GITHUB_OIDC_URL = 'https://token.actions.githubusercontent.com';
export const GITHUB_OIDC_HOST = 'token.actions.githubusercontent.com';
export const GITHUB_OIDC_AUDIENCE = 'sts.amazonaws.com';

/** The CDK bootstrap roles a deploy needs. */
export const CDK_BOOTSTRAP_ROLE_KINDS = [
  'deploy-role',
  'file-publishing-role',
  'image-publishing-role',
  'lookup-role',
] as const;

export interface GitHubOidcStackProps extends StackProps {
  /**
   * The repository allowed to deploy, as owner/name.
   * @default 'ricokahler/longtweet.io'
   */
  readonly repository?: string;
  /**
   * GitHub environments that get a deploy role in this account, usually one:
   * deploy this stack in the staging account with ['staging'] and in the
   * production account with ['production'].
   */
  readonly environments: readonly string[];
  /**
   * Allow the production role in the same account as another environment's
   * role. The other role can then deploy production through the shared CDK
   * bootstrap roles, without the production approval. Off by default.
   * @default false
   */
  readonly sharedAccount?: boolean;
  /**
   * An AWS account can have only one OIDC provider per URL. If this account
   * already has one for token.actions.githubusercontent.com, pass its ARN and
   * this stack reuses it instead of creating a second one.
   * @default a new provider is created
   */
  readonly existingProviderArn?: string;
  /**
   * The CDK bootstrap qualifier (`cdk bootstrap --qualifier`).
   * @default 'hnb659fds', the CDK default
   */
  readonly cdkQualifier?: string;
  /**
   * Regions whose CDK bootstrap roles the deploy roles may assume.
   * @default ['us-east-1']
   */
  readonly regions?: readonly string[];
}

export class GitHubOidcStack extends Stack {
  public readonly provider: iam.IOidcProvider;
  /** Deploy role per GitHub environment name. */
  public readonly deployRoles: Record<string, iam.Role> = {};

  constructor(scope: Construct, id: string, props: GitHubOidcStackProps) {
    super(scope, id, {
      description:
        'Long Tweet: GitHub Actions OIDC provider and per-environment deploy roles (deployed by hand, once per account)',
      ...props,
    });

    const repository = props.repository ?? 'ricokahler/longtweet.io';
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
      throw new Error(`GitHubOidcStack: repository must be owner/name, got "${repository}"`);
    }
    const environments = [...new Set(props.environments)];
    if (environments.length === 0) {
      throw new Error('GitHubOidcStack: give at least one GitHub environment');
    }
    if (environments.includes('production') && environments.length > 1) {
      if (!props.sharedAccount) {
        throw new Error(
          `GitHubOidcStack: production shares this account with ${environments.filter((e) => e !== 'production').join(', ')}. ` +
            'Their roles could deploy production through the shared CDK bootstrap roles. ' +
            'Use a separate AWS account for production, or pass sharedAccount (-c githubOidcSharedAccount=true) to accept that.',
        );
      }
      Annotations.of(this).addWarningV2(
        'longtweet:github-oidc-shared-account',
        'GitHubOidcStack: production shares an account with another environment, so that role can deploy production without the production approval.',
      );
    }
    for (const env of environments) {
      // GitHub allows more, but these names end up in role names and claims.
      if (!/^[a-z0-9-]+$/.test(env)) {
        throw new Error(
          `GitHubOidcStack: environment must be lowercase letters, digits or hyphens, got "${env}"`,
        );
      }
    }
    const qualifier = props.cdkQualifier ?? 'hnb659fds';
    const regions = props.regions ?? ['us-east-1'];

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

    const bootstrapRoleArns = regions.flatMap((region) =>
      CDK_BOOTSTRAP_ROLE_KINDS.map(
        (kind) =>
          `arn:${Aws.PARTITION}:iam::${Aws.ACCOUNT_ID}:role/cdk-${qualifier}-${kind}-${Aws.ACCOUNT_ID}-${region}`,
      ),
    );

    for (const env of environments) {
      const role = new iam.Role(this, `DeployRole-${env}`, {
        roleName: `longtweet-github-deploy-${env}`,
        description: `GitHub Actions deploys of ${repository} in the "${env}" environment. Can only assume the CDK bootstrap roles.`,
        maxSessionDuration: Duration.hours(1),
        assumedBy: new iam.WebIdentityPrincipal(this.provider.oidcProviderArn, {
          StringEquals: {
            [`${GITHUB_OIDC_HOST}:aud`]: GITHUB_OIDC_AUDIENCE,
            [`${GITHUB_OIDC_HOST}:sub`]: `repo:${repository}:environment:${env}`,
          },
        }),
      });
      role.addToPolicy(
        new iam.PolicyStatement({
          sid: 'AssumeCdkBootstrapRoles',
          actions: ['sts:AssumeRole', 'sts:TagSession'],
          resources: bootstrapRoleArns,
        }),
      );
      this.deployRoles[env] = role;

      new CfnOutput(this, `DeployRoleArn-${env}`, {
        description: `Set this as the GitHub variable AWS_${env.toUpperCase().replace(/-/g, '_')}_ROLE_ARN`,
        value: role.roleArn,
      });
    }
  }
}

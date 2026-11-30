import { readFileSync } from 'node:fs';
import { App } from 'aws-cdk-lib';
import { DEPLOY_REGION, PRODUCTION_STAGE, stackName, stageConfig } from '../config';
import {
  applyDeployGuardrails,
  deployAccessSynthesizer,
  GitHubOidcStack,
  pinsFromStackResources,
  type StageAccess,
} from '../lib/github-oidc-stack';
import { LongTweetStack } from '../lib/longtweet-stack';
import { monitorStack } from '../lib/monitoring';

// One stack per stage, all from the same code. Pick the stage with
//   npm run deploy -- --stage staging
// (or `cdk synth -c stage=staging`). Without one, a personal dev stage is used.

const app = new App();

const stage = String(app.node.tryGetContext('stage') ?? process.env.STAGE ?? 'dev');
const destroyOnRemoval = String(app.node.tryGetContext('destroyOnRemoval') ?? '') === 'true';
const config = stageConfig(stage, { destroyOnRemoval });

// Production changes go only through the manual promote workflow. The real
// enforcement is in AWS: the production account's CDK bootstrap trusts only
// the promote role (docs/runbook.md#one-time-setup, from the ops PR). This
// check only stops accidents: without the marker the promote workflow sets,
// the app refuses to render production at all. The stack also has
// termination protection.
if (stage === PRODUCTION_STAGE && process.env.LONGTWEET_ALLOW_PRODUCTION_DEPLOY !== 'yes') {
  throw new Error(
    'Refusing to synthesize LongTweet-production: production is changed only by the promote workflow ' +
      '(LONGTWEET_ALLOW_PRODUCTION_DEPLOY=yes). In AWS, the production account trusts only the promote ' +
      'role; see docs/runbook.md#one-time-setup and #promote.',
  );
}

const stack = new LongTweetStack(app, stackName(stage), {
  config,
  description: `Long Tweet (${stage}): on-demand static site generation on S3 and CloudFront`,
  // Every stage lives in us-east-1, where CloudFront certificates and
  // metrics live. The account comes from the CDK CLI's credentials; without
  // them (CI) the stack synthesizes account-agnostic.
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: DEPLOY_REGION },
  tags: { project: 'longtweet', stage },
  monitoring: monitorStack,
  // Staging and production deploy through their own scoped roles, with a
  // permissions boundary on every role (see infra/lib/github-oidc-stack.ts).
  synthesizer: deployAccessSynthesizer(stage),
});
applyDeployGuardrails(stack, stage);

// GitHub Actions deploy access and IAM guardrails (OIDC, no stored AWS keys).
// Deployed by hand with your own credentials, once per AWS account, before
// `cdk bootstrap`, and only defined when asked for:
//   npx cdk deploy LongTweet-GitHubOidc -c githubEnvironments=staging
// After a stage's first deploy, pin its policies to the deployed ids:
//   aws cloudformation describe-stack-resources --stack-name LongTweet-staging > stack-resources.json
//   npx cdk deploy LongTweet-GitHubOidc -c githubEnvironments=staging -c stageResources=stack-resources.json
// See docs/runbook.md, "One-time setup".
const githubEnvironments = app.node.tryGetContext('githubEnvironments') as string | undefined;
if (githubEnvironments) {
  const environments = githubEnvironments
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
  const context = (key: string) => app.node.tryGetContext(key) as string | undefined;
  const stages: Record<string, StageAccess> = {};
  for (const env of environments) {
    // -c stageResources=<file>, or -c stageResources.<env>=<file> when one
    // account holds more than one stage.
    const file =
      context(`stageResources.${env}`) ??
      (environments.length === 1 ? context('stageResources') : undefined);
    stages[env] = {
      domain: stageConfig(env).domain,
      pins: file
        ? pinsFromStackResources(env, JSON.parse(readFileSync(file, 'utf8')) as unknown)
        : undefined,
    };
  }
  new GitHubOidcStack(app, 'LongTweet-GitHubOidc', {
    env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: DEPLOY_REGION },
    environments,
    stages,
    existingProviderArn: context('githubOidcProviderArn'),
    sharedAccount: context('githubOidcSharedAccount') === 'true',
    tags: { project: 'longtweet' },
  });
}

import { App } from 'aws-cdk-lib';
import { DEPLOY_REGION, stackName, stageConfig } from '../config';
import { LongTweetStack } from '../lib/longtweet-stack';

// One stack per stage, all from the same code. Pick the stage with
//   npm run deploy -- --stage staging
// (or `cdk synth -c stage=staging`). Without one, a personal dev stage is used.

const app = new App();

const stage = String(app.node.tryGetContext('stage') ?? process.env.STAGE ?? 'dev');
const destroyOnRemoval = String(app.node.tryGetContext('destroyOnRemoval') ?? '') === 'true';
const config = stageConfig(stage, { destroyOnRemoval });

new LongTweetStack(app, stackName(stage), {
  config,
  description: `Long Tweet (${stage}): on-demand static site generation on S3 and CloudFront`,
  // Every stage lives in us-east-1, where CloudFront certificates and
  // metrics live. The account comes from the CDK CLI's credentials; without
  // them (CI) the stack synthesizes account-agnostic.
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: DEPLOY_REGION },
  tags: { project: 'longtweet', stage },
});

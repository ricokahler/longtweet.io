import { App } from 'aws-cdk-lib';
import { DEPLOY_REGION, PRODUCTION_STAGE, stackName, stageConfig } from '../config';
import { LongTweetStack } from '../lib/longtweet-stack';

// One stack per stage, all from the same code. Pick the stage with
//   npm run deploy -- --stage staging
// (or `cdk synth -c stage=staging`). Without one, a personal dev stage is used.

const app = new App();

const stage = String(app.node.tryGetContext('stage') ?? process.env.STAGE ?? 'dev');
const destroyOnRemoval = String(app.node.tryGetContext('destroyOnRemoval') ?? '') === 'true';
const config = stageConfig(stage, { destroyOnRemoval });

// Production changes go only through the manual promote workflow and its
// role (added in the ops PR), which sets this marker. Without it the app
// refuses to render production at all, so a stray `cdk deploy -c
// stage=production` cannot reach it. The stack also has termination
// protection.
if (stage === PRODUCTION_STAGE && process.env.LONGTWEET_ALLOW_PRODUCTION_DEPLOY !== 'yes') {
  throw new Error(
    'Refusing to synthesize LongTweet-production: production is changed only by the promote workflow ' +
      '(LONGTWEET_ALLOW_PRODUCTION_DEPLOY=yes).',
  );
}

new LongTweetStack(app, stackName(stage), {
  config,
  description: `Long Tweet (${stage}): on-demand static site generation on S3 and CloudFront`,
  // Every stage lives in us-east-1, where CloudFront certificates and
  // metrics live. The account comes from the CDK CLI's credentials; without
  // them (CI) the stack synthesizes account-agnostic.
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: DEPLOY_REGION },
  tags: { project: 'longtweet', stage },
});

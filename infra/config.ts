// Per-stage settings for the Long Tweet CDK app. One stack per stage, all
// built from the same code: LongTweet-<stage>.
//
//   staging      shared pre-production stage
//   production   defined here, but only ever deployed by the manual promote
//                workflow. longtweet.io keeps running legacy/ until then.
//   anything else (for example dev-rico) is a personal dev stage

export type RemovalMode = 'retain' | 'destroy';

export interface DomainConfig {
  /** For example "staging.example.com". */
  readonly name: string;
  /** ACM certificate for `name`. Must be in us-east-1 (a CloudFront rule). */
  readonly certificateArn: string;
  /** When set, the stack creates A and AAAA alias records in this zone. */
  readonly hostedZone?: { readonly id: string; readonly name: string };
}

export interface StageConfig {
  readonly stage: string;
  readonly siteName: string;
  readonly signups: 'open' | 'closed';
  /** Optional custom domain. Without it the site uses its cloudfront.net URL. */
  readonly domain?: DomainConfig;
  /** Monthly AWS budget in USD (used by the monitoring construct). */
  readonly monthlyBudgetUsd?: number;
  /**
   * CloudFront additional metrics (cache hit rate, origin latency, error rate
   * per status code). Billed as CloudWatch custom metrics, so off by default.
   */
  readonly cloudFrontAdditionalMetrics?: boolean;
  /** Owner dashboard billing panel. Off by default. */
  readonly adminCostExplorer?: boolean;
  /** Optional restricted billing view when the billing panel is enabled. */
  readonly adminCostBillingViewArn?: string;
  /**
   * Route 53 health checks on a synthetic post page and /api/health, every
   * 30 seconds from 3 regions, alarmed even at zero traffic. They are the
   * largest fixed cost of a small stage (docs/cost.md), so only production
   * turns them on; staging is checked by the live eval on every deploy.
   */
  readonly healthChecks?: boolean;
  /**
   * What happens to the bucket and table when the stack is deleted. Retain
   * by default; a throwaway stage can opt into destroy with
   * `-c destroyOnRemoval=true` (refused for production).
   */
  readonly removalPolicy: RemovalMode;
  readonly priceClass: 'PriceClass_100' | 'PriceClass_200' | 'PriceClass_All';
  /** API Gateway stage throttling, a global safety net in front of Lambda. */
  readonly apiThrottle: { readonly rateLimit: number; readonly burstLimit: number };
}

/** Every stage deploys here: CloudFront certificates and metrics live in us-east-1. */
export const DEPLOY_REGION = 'us-east-1';

export const PRODUCTION_STAGE = 'production';
export const STAGING_STAGE = 'staging';

const defaults = {
  siteName: 'Long Tweet',
  signups: 'open',
  removalPolicy: 'retain',
  priceClass: 'PriceClass_100',
  apiThrottle: { rateLimit: 50, burstLimit: 100 },
} as const satisfies Partial<StageConfig>;

const STAGES: Record<string, Omit<StageConfig, 'stage'>> = {
  [STAGING_STAGE]: {
    ...defaults,
    // domain: { name: 'staging.longtweet.io', certificateArn: 'arn:aws:acm:us-east-1:...' },
    monthlyBudgetUsd: 10,
  },
  [PRODUCTION_STAGE]: {
    ...defaults,
    // Fill in when production moves off legacy/:
    // domain: { name: 'longtweet.io', certificateArn: '...', hostedZone: { id: '...', name: 'longtweet.io' } },
    // The alarm email is never committed (this repo is public): deploys pass
    // it as LONGTWEET_ALARM_EMAIL or -c alarmEmail=... (docs/runbook.md).
    monthlyBudgetUsd: 25,
    healthChecks: true,
    priceClass: 'PriceClass_All',
    apiThrottle: { rateLimit: 200, burstLimit: 400 },
  },
};

const STAGE_PATTERN = /^[a-z][a-z0-9-]{1,23}$/;

export function isValidStageName(stage: string): boolean {
  return STAGE_PATTERN.test(stage);
}

export function stackName(stage: string): string {
  return `LongTweet-${stage}`;
}

export interface StageOverrides {
  destroyOnRemoval?: boolean;
}

export function stageConfig(stage: string, overrides: StageOverrides = {}): StageConfig {
  if (!isValidStageName(stage)) {
    throw new Error(
      `Invalid stage "${stage}": use 2 to 24 lowercase letters, digits or dashes, starting with a letter.`,
    );
  }
  const base = STAGES[stage] ?? { ...defaults };
  let removalPolicy: RemovalMode = base.removalPolicy;
  if (overrides.destroyOnRemoval) {
    if (stage === PRODUCTION_STAGE) {
      throw new Error('Production data is always retained; destroyOnRemoval is not allowed.');
    }
    removalPolicy = 'destroy';
  }
  return { ...base, stage, removalPolicy };
}

export function definedStages(): string[] {
  return Object.keys(STAGES);
}

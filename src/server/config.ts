import type { XConsumer } from './auth/x';

export interface AppConfig {
  /** Deployment stage, for example "staging" (from STAGE; "local" for the local server). */
  stage: string;
  siteName: string;
  /** Public origin without trailing slash. Null means "use the request's origin". */
  siteUrl: string | null;
  signups: 'open' | 'closed';
  /** Set when sign in with X is configured. */
  x: XConsumer | null;
  limits: {
    postsPerHour: number;
    authAttemptsPerWindow: number;
    authWindowMs: number;
    /** "Download all" comes in parts of at most this many posts... */
    exportPartMaxPosts: number;
    /** ...and at most about this many bytes of post content. */
    exportPartMaxBytes: number;
    /**
     * Reading one part's posts stops after this time; the part then holds
     * what was read so far. Leaves room to zip and upload within a request.
     */
    exportPartBudgetMs: number;
    /** DELETE /api/me removes at most this many posts (then sessions) per request... */
    deletionSliceItems: number;
    /** ...and reports back after about this time, to be called again. */
    deletionBudgetMs: number;
  };
}

export const DEFAULT_LIMITS: AppConfig['limits'] = {
  postsPerHour: 30,
  authAttemptsPerWindow: 10,
  authWindowMs: 10 * 60 * 1000,
  exportPartMaxPosts: 200,
  exportPartMaxBytes: 20 * 1024 * 1024,
  exportPartBudgetMs: 6_000,
  deletionSliceItems: 100,
  deletionBudgetMs: 6_000,
};

export function normalizeSiteUrl(value: string | undefined | null): string | null {
  if (!value) return null;
  const url = new URL(value);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error(`SITE_URL must be http(s): ${value}`);
  }
  return url.origin;
}

/** Settings shared by the Lambda and the local server, from environment variables. */
export function baseConfigFromEnv(env: NodeJS.ProcessEnv): Omit<AppConfig, 'x'> {
  const signups = (env.SIGNUPS ?? 'open').toLowerCase();
  if (signups !== 'open' && signups !== 'closed') {
    throw new Error('SIGNUPS must be "open" or "closed"');
  }
  return {
    stage: env.STAGE?.trim() || 'local',
    siteName: env.SITE_NAME?.trim() || 'Long Tweet',
    siteUrl: normalizeSiteUrl(env.SITE_URL),
    signups,
    limits: { ...DEFAULT_LIMITS },
  };
}

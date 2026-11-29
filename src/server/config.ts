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
  };
}

export const DEFAULT_LIMITS: AppConfig['limits'] = {
  postsPerHour: 30,
  authAttemptsPerWindow: 10,
  authWindowMs: 10 * 60 * 1000,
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

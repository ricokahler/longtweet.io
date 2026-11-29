// Values shared by the infrastructure, the API and the local server.

export const APP_PREFIX = 'app/';
export const POSTS_PREFIX = 'posts/';
export const CONTENT_PREFIX = 'content/';

export function pageKey(postId: string): string {
  return `${POSTS_PREFIX}${postId}`;
}

export function contentKey(postId: string): string {
  return `${CONTENT_PREFIX}${postId}.json`;
}

/** Parameter Store path for a stage, for example /longtweet/staging. */
export function ssmPrefix(stage: string): string {
  return `/longtweet/${stage}`;
}

/**
 * Post pages: one hour in browsers, a year in CloudFront. Deleting a post
 * invalidates it in CloudFront.
 */
export const POST_CACHE_CONTROL = 'public, max-age=3600, s-maxage=31536000';

export const ROBOTS_NOINDEX = 'noindex, nofollow';

/**
 * Headers sent with every response (CloudFront response headers policy, and
 * the local server). Page-specific Content-Security-Policy rules live in a
 * meta tag inside each page, because S3 cannot send per-object headers. The
 * header CSP below only adds rules that a meta tag cannot express.
 */
export const RESPONSE_SECURITY_HEADERS = {
  contentSecurityPolicy: "frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
  permissionsPolicy: 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  referrerPolicy: 'no-referrer',
  frameOptions: 'DENY',
  contentTypeOptions: 'nosniff',
} as const;

/** CSP for the single-page app, injected as a meta tag at build time. */
export const APP_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; " +
  "connect-src 'self'; font-src 'none'; object-src 'none'; base-uri 'none'; form-action 'self'";

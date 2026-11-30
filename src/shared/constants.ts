// Values shared by the infrastructure, the API and the local server.

export const APP_PREFIX = 'app/';
export const POSTS_PREFIX = 'posts/';
export const CONTENT_PREFIX = 'content/';
export const EXPORTS_PREFIX = 'exports/';

export function pageKey(postId: string): string {
  return `${POSTS_PREFIX}${postId}`;
}

export function contentKey(postId: string): string {
  return `${CONTENT_PREFIX}${postId}.json`;
}

/** Header CloudFront adds to every API request; the API rejects requests without it. */
export const ORIGIN_SECRET_HEADER = 'x-origin-verify';

/** Parameter Store path for a stage, for example /longtweet/staging. */
export function ssmPrefix(stage: string): string {
  return `/longtweet/${stage}`;
}

/**
 * Post pages: CloudFront keeps them for a year (s-maxage) and drops them when
 * a post is deleted (invalidation). Browsers must revalidate every time
 * (max-age=0, must-revalidate), so a deleted post does not linger in a
 * reader's cache; revalidation is a cheap 304 from the edge.
 */
export const POST_CACHE_CONTROL = 'public, max-age=0, must-revalidate, s-maxage=31536000';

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
export const ADMIN_SESSION_COOKIE = '__Host-longtweet-admin';
export const CDN_VIEWER_IP_HEADER = 'x-longtweet-viewer-ip';

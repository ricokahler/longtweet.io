// Request routing for everything that is not /api/*.
//
// This one module decides where a URL path goes, for both:
//   - the CloudFront Function in front of S3 (infra/lib/edge-functions.ts
//     compiles this file into it), and
//   - the local development server (src/server/local.ts).
//
// It must stay dependency-free and use only plain JavaScript that the
// CloudFront Functions runtime (cloudfront-js-2.0) supports: var, function
// declarations, regular expressions and simple string methods. No imports,
// classes, optional chaining, spread or destructuring. Types are fine (they
// are stripped at build time). Every top-level export must be a `var` or a
// `function` so the build can drop the `export` keyword.

export interface ApiRoute {
  kind: 'api';
}
export interface AppRoute {
  kind: 'app';
  key: string;
}
export interface FileRoute {
  kind: 'file';
  key: string;
}
export interface PostRoute {
  kind: 'post';
  key: string;
  id: string;
}
export interface RedirectRoute {
  kind: 'redirect';
  location: string;
}
export interface NotFoundRoute {
  kind: 'notFound';
  key: string;
}
export type Route = ApiRoute | AppRoute | FileRoute | PostRoute | RedirectRoute | NotFoundRoute;

// Paths served by the single-page app. Each one maps to app/index.html.
export var APP_ROUTES: string[] = [
  '/',
  '/compose',
  '/posts',
  '/sign-in',
  '/callback',
  '/about',
  '/privacy',
  '/terms',
];

// Single files at the site root, served from app/. /author.js is the author
// controls that a post page loads for its signed-in author only.
export var ROOT_FILES: string[] = ['/favicon.svg', '/robots.txt', '/author.js'];

// Images at the site root that 2020 posts embed (for example the original
// "on-demand static site generation" post). The migration copies them to
// legacy/<name>; site deploys never touch that prefix.
export var LEGACY_FILES: string[] = [
  '/load-test-result.png',
  '/longtweet-network-tab.png',
  '/lighthouse-vs.jpg',
];
export var LEGACY_PREFIX = 'legacy/';

// Path names that can never be post ids. New ids are always 9 characters, so
// they cannot collide with these, but keep this list in sync with routes.
export var RESERVED_NAMES: string[] = [
  'compose',
  'posts',
  'sign-in',
  'callback',
  'about',
  'privacy',
  'terms',
  'api',
  'assets',
  'app',
  'content',
  'legacy',
  'exports',
  'healthchk',
];

// New post ids are exactly 9 characters from [A-Za-z0-9_-]. The 2020 site
// used shortid, which produced mostly 9-character ids but can produce 7 to
// 14, so the router accepts that whole range to keep every old link working.
export var POST_ID_PATTERN: RegExp = /^[A-Za-z0-9_-]{7,14}$/;

export var ADMIN_INDEX_KEY = 'app/admin.html';

export function isAdminPath(uri: string): boolean {
  return uri === '/admin' || uri === '/admin/enroll';
}

export var APP_INDEX_KEY = 'app/index.html';

// A synthetic post page for uptime checks, stored at posts/healthchk like any
// post (a CDK custom resource writes it, with permission for that one key),
// so a check that loads /healthchk exercises the same path readers use.
// Reserved, so no real post can take the id.
export var HEALTH_FIXTURE_ID = 'healthchk';
export var HEALTH_FIXTURE_KEY = 'posts/healthchk';
export var NOT_FOUND_KEY = 'app/404.html';
export var POSTS_PREFIX = 'posts/';

export function isPostId(value: string): boolean {
  return POST_ID_PATTERN.test(value) && RESERVED_NAMES.indexOf(value) === -1;
}

export function postKey(id: string): string {
  return POSTS_PREFIX + id;
}

function isSafeAssetPath(rest: string): boolean {
  if (rest.length === 0 || rest.length > 200) return false;
  var parts = rest.split('/');
  for (var i = 0; i < parts.length; i++) {
    var part = parts[i];
    if (part === '' || part === '.' || part === '..') return false;
  }
  return /^[A-Za-z0-9._/-]+$/.test(rest);
}

export function routeRequest(uri: string): Route {
  if (uri === '/api' || uri.indexOf('/api/') === 0) {
    return { kind: 'api' };
  }

  // Trailing slashes: /compose/ -> /compose, /abc123xyz/ -> /abc123xyz
  if (uri.length > 1 && uri.charAt(uri.length - 1) === '/') {
    var trimmed = uri.replace(/\/+$/, '');
    if (trimmed === '') trimmed = '/';
    var target = routeRequest(trimmed);
    if (target.kind === 'app' || target.kind === 'post') {
      return { kind: 'redirect', location: trimmed };
    }
    return { kind: 'notFound', key: NOT_FOUND_KEY };
  }

  if (isAdminPath(uri)) return { kind: 'app', key: ADMIN_INDEX_KEY };
  if (APP_ROUTES.indexOf(uri) !== -1 || uri === '/index.html') {
    return { kind: 'app', key: APP_INDEX_KEY };
  }

  if (uri.indexOf('/assets/') === 0) {
    var rest = uri.slice('/assets/'.length);
    if (isSafeAssetPath(rest)) {
      return { kind: 'file', key: 'app/assets/' + rest };
    }
    return { kind: 'notFound', key: NOT_FOUND_KEY };
  }

  if (ROOT_FILES.indexOf(uri) !== -1) {
    return { kind: 'file', key: 'app' + uri };
  }

  if (LEGACY_FILES.indexOf(uri) !== -1) {
    return { kind: 'file', key: LEGACY_PREFIX + uri.slice(1) };
  }

  var name = uri.slice(1);
  if (name === HEALTH_FIXTURE_ID) {
    return { kind: 'post', key: HEALTH_FIXTURE_KEY, id: HEALTH_FIXTURE_ID };
  }
  if (isPostId(name)) {
    return { kind: 'post', key: postKey(name), id: name };
  }

  return { kind: 'notFound', key: NOT_FOUND_KEY };
}

/**
 * The Location for a canonical redirect, keeping the query string (for
 * example the oauth_token and oauth_verifier X adds to /callback/).
 * `query` is the raw query string without "?".
 */
export function redirectLocation(path: string, query: string): string {
  return query ? path + '?' + query : path;
}

// Used by the SPA router so links to post pages do a full page load.
export var APP_ROUTE_PATTERN: RegExp =
  /^\/(compose|posts|sign-in|callback|about|privacy|terms|admin(?:\/enroll)?)?(?:[?#]|$)/;

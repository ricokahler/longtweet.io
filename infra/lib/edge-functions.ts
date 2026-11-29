import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'esbuild';

// Builds the CloudFront Functions (cloudfront-js-2.0) from the shared routing
// module, so the edge and the local dev server route requests the same way.

const ROUTING_SOURCE = fileURLToPath(new URL('../../src/shared/routing.ts', import.meta.url));

/** The routing module as plain JavaScript with the `export` keywords removed. */
export function routingModuleJs(): string {
  const source = readFileSync(ROUTING_SOURCE, 'utf8');
  const { code } = transformSync(source, { loader: 'ts', format: 'esm', target: 'es2020' });
  // esbuild either keeps `export` on the declarations or collects the names
  // into one `export { ... };` list at the end. Drop both forms.
  const js = code
    .replace(/^export\s+(?=(var|function)\s)/gm, '')
    .replace(/^export\s*\{[^}]*\};?[ \t]*$/gm, '');
  if (/^\s*(export|import)\s/m.test(js)) {
    throw new Error('routing.ts must only export `var` and `function` declarations');
  }
  return js;
}

/** Serializes a CloudFront Functions querystring object back to a raw query string. */
export const QUERYSTRING_JS = `
function rawQuery(querystring) {
  var parts = [];
  for (var key in querystring) {
    var entry = querystring[key];
    var values = entry.multiValue ? entry.multiValue : [entry];
    for (var i = 0; i < values.length; i++) {
      parts.push(values[i].value === '' ? key : key + '=' + values[i].value);
    }
  }
  return parts.join('&');
}
`;

/**
 * Viewer request: rewrite the URI to the S3 object to serve.
 *   SPA routes        -> /app/index.html
 *   /assets/*         -> /app/assets/*
 *   post ids          -> /posts/{id}
 *   everything else, including direct requests for internal keys
 *   (/app/..., /posts/..., /content/...): a key that never exists, so S3
 *   answers 403 and the distribution's error response serves the 404 page
 *   with status 404 (the same path a deleted post takes).
 * The error page itself (/app/404.html) passes through so CloudFront can
 * fetch it; the viewer-response function gives direct requests status 404.
 */
export function viewerRequestCode(): string {
  return `${routingModuleJs()}${QUERYSTRING_JS}
var MISSING_URI = '/app/__not_found__';
function handler(event) {
  var request = event.request;
  if (isNotFoundPage(request.uri)) {
    return request;
  }
  var route = routeRequest(request.uri);
  if (route.kind === 'redirect') {
    return {
      statusCode: 301,
      statusDescription: 'Moved Permanently',
      headers: { location: { value: redirectLocation(route.location, rawQuery(request.querystring)) } }
    };
  }
  if (route.kind === 'app' || route.kind === 'file' || route.kind === 'post') {
    request.uri = '/' + route.key;
  } else {
    request.uri = MISSING_URI;
  }
  return request;
}
`;
}

/**
 * Viewer response (runs only for responses below 400):
 *  - post pages are unlisted, so tell crawlers not to index them. The request
 *    URI may be the one the viewer sent (/{id}) or the rewritten one
 *    (/posts/{id}), so both forms are recognised.
 *  - a direct request for the 404 page gets status 404, not 200.
 */
export function viewerResponseCode(): string {
  return `${routingModuleJs()}
function handler(event) {
  var response = event.response;
  var uri = event.request.uri;
  if (isNotFoundPage(uri)) {
    response.statusCode = 404;
    response.statusDescription = 'Not Found';
    return response;
  }
  var isPost =
    uri.indexOf('/' + POSTS_PREFIX) === 0 ||
    uri === '/' + HEALTH_FIXTURE_KEY ||
    routeRequest(uri).kind === 'post';
  if (isPost) {
    response.headers['x-robots-tag'] = { value: 'noindex, nofollow' };
  }
  return response;
}
`;
}

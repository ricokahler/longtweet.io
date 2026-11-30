import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'esbuild';
import { CDN_VIEWER_IP_HEADER } from '../../src/shared/constants';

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
 *   post ids          -> /posts/{id} (a missing one makes S3 answer 403,
 *                        which the distribution turns into the 404 page)
 *   everything else, including every internal path (/app/..., /posts/...,
 *   /content/...): a 404 generated right here, so S3 is never asked.
 */
export function viewerRequestCode(notFoundHtml: string): string {
  return `${routingModuleJs()}${QUERYSTRING_JS}
var NOT_FOUND_HTML = ${JSON.stringify(notFoundHtml)};
function handler(event) {
  var request = event.request;
  var route = routeRequest(request.uri);
  if (route.kind === 'api' && request.uri.indexOf('/api/') === 0) {
    request.headers['${CDN_VIEWER_IP_HEADER}'] = { value: event.viewer.ip };
    return request;
  }
  if (route.kind === 'redirect') {
    return {
      statusCode: 301,
      statusDescription: 'Moved Permanently',
      headers: { location: { value: redirectLocation(route.location, rawQuery(request.querystring)) } }
    };
  }
  if (route.kind === 'app' || route.kind === 'file' || route.kind === 'post') {
    request.uri = '/' + route.key;
    return request;
  }
  return {
    statusCode: 404,
    statusDescription: 'Not Found',
    headers: {
      'content-type': { value: 'text/html; charset=utf-8' },
      'cache-control': { value: 'public, max-age=300' }
    },
    body: { encoding: 'text', data: NOT_FOUND_HTML }
  };
}
`;
}

/**
 * Viewer response (runs only for responses below 400): post pages are
 * unlisted, so tell crawlers not to index them. The request URI may be the
 * one the viewer sent (/{id}) or the rewritten one (/posts/{id}), so both
 * forms are recognised.
 */
export function viewerResponseCode(): string {
  return `${routingModuleJs()}
function handler(event) {
  var response = event.response;
  var uri = event.request.uri;
  var isPost = uri.indexOf('/' + POSTS_PREFIX) === 0 || routeRequest(uri).kind === 'post';
  if (isPost || isAdminPath(uri) || uri === '/' + ADMIN_INDEX_KEY) {
    response.headers['x-robots-tag'] = { value: 'noindex, nofollow' };
  }
  if (isAdminPath(uri) || uri === '/' + ADMIN_INDEX_KEY) {
    response.headers['cache-control'] = { value: 'no-store' };
  }
  return response;
}
`;
}

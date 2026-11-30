import { runInNewContext } from 'node:vm';
import { CDN_VIEWER_IP_HEADER } from './constants';
import { describe, expect, it } from 'vitest';
import {
  routingModuleJs,
  viewerRequestCode,
  viewerResponseCode,
} from '../../infra/lib/edge-functions';
import { renderNotFoundPage } from './render/not-found-page';
import {
  APP_ROUTE_PATTERN,
  ADMIN_INDEX_KEY,
  HEALTH_FIXTURE_KEY,
  isPostId,
  redirectLocation,
  routeRequest,
  type Route,
} from './routing';

describe('routeRequest', () => {
  it.each([
    '/',
    '/compose',
    '/posts',
    '/sign-in',
    '/callback',
    '/about',
    '/privacy',
    '/terms',
    '/index.html',
  ])('sends the app route %s to app/index.html', (uri) => {
    expect(routeRequest(uri)).toEqual({ kind: 'app', key: 'app/index.html' });
  });

  it.each(['/admin', '/admin/enroll'])('uses the private app shell at %s', (uri) => {
    expect(routeRequest(uri)).toEqual({ kind: 'app', key: ADMIN_INDEX_KEY });
    expect(APP_ROUTE_PATTERN.test(uri)).toBe(true);
    expect(routeRequest(uri + '/')).toEqual({ kind: 'redirect', location: uri });
  });

  it('maps assets and root files into app/', () => {
    expect(routeRequest('/assets/index-DlcwtHaQ.js')).toEqual({
      kind: 'file',
      key: 'app/assets/index-DlcwtHaQ.js',
    });
    expect(routeRequest('/favicon.svg')).toEqual({ kind: 'file', key: 'app/favicon.svg' });
    expect(routeRequest('/robots.txt')).toEqual({ kind: 'file', key: 'app/robots.txt' });
    expect(routeRequest('/author.js')).toEqual({ kind: 'file', key: 'app/author.js' });
  });

  it('serves the allowlisted 2020 images from legacy/', () => {
    expect(routeRequest('/load-test-result.png')).toEqual({
      kind: 'file',
      key: 'legacy/load-test-result.png',
    });
    expect(routeRequest('/lighthouse-vs.jpg')).toMatchObject({ key: 'legacy/lighthouse-vs.jpg' });
    expect(routeRequest('/legacy/lighthouse-vs.jpg').kind).toBe('notFound');
    expect(routeRequest('/other-image.png').kind).toBe('notFound');
  });

  it("maps 9-character ids (today's URL shape) to posts/{id}", () => {
    expect(routeRequest('/3hiz8afxa')).toEqual({
      kind: 'post',
      key: 'posts/3hiz8afxa',
      id: '3hiz8afxa',
    });
    expect(routeRequest('/qpJncGe8b')).toEqual({
      kind: 'post',
      key: 'posts/qpJncGe8b',
      id: 'qpJncGe8b',
    });
    expect(routeRequest('/A_b-C1d2E')).toMatchObject({ kind: 'post', id: 'A_b-C1d2E' });
  });

  it('accepts the 7 to 14 character range that shortid produced', () => {
    expect(routeRequest('/abcdefg').kind).toBe('post');
    expect(routeRequest('/abcdefghijklmn').kind).toBe('post');
    expect(routeRequest('/abcdef').kind).toBe('notFound');
    expect(routeRequest('/abcdefghijklmno').kind).toBe('notFound');
  });

  it('never treats reserved names as ids', () => {
    for (const name of ['compose', 'sign-in', 'privacy', 'callback', 'content']) {
      expect(isPostId(name)).toBe(false);
    }
  });

  it('sends /api to the API', () => {
    expect(routeRequest('/api/posts')).toEqual({ kind: 'api' });
    expect(routeRequest('/api')).toEqual({ kind: 'api' });
  });

  it('serves the uptime fixture at a reserved id, from the app deploy', () => {
    expect(routeRequest('/healthchk')).toEqual({
      kind: 'post',
      key: HEALTH_FIXTURE_KEY,
      id: 'healthchk',
    });
    expect(isPostId('healthchk')).toBe(false);
  });

  it('keeps the query string on canonical redirects (both sides use redirectLocation)', () => {
    expect(redirectLocation('/callback', 'oauth_token=a&oauth_verifier=b')).toBe(
      '/callback?oauth_token=a&oauth_verifier=b',
    );
    expect(redirectLocation('/compose', '')).toBe('/compose');
  });

  it('redirects a trailing slash on app routes and post ids', () => {
    expect(routeRequest('/compose/')).toEqual({ kind: 'redirect', location: '/compose' });
    expect(routeRequest('/3hiz8afxa/')).toEqual({ kind: 'redirect', location: '/3hiz8afxa' });
  });

  // CloudFront must never serve raw bucket keys: only the routes above.
  it.each([
    '/content/3hiz8afxa.json',
    '/content/',
    '/posts/3hiz8afxa',
    '/posts/3hiz8afxa/',
    '/app/index.html',
    '/app/admin.html',
    '/app/assets/index.js',
    '/app/404.html',
    '/3hiz8afxa.json',
    '/3hiz8afxa/extra',
    '/assets/../content/x.json',
    '/assets/./x.js',
    '/assets/',
    '/assets//x.js',
    '/.env',
    '/%2e%2e/content/x',
    '/content%2Fx',
    '/compose.html',
    '/Compose/x',
    '/favicon.ico',
  ])('sends %s to the 404 page', (uri) => {
    expect(routeRequest(uri)).toEqual({ kind: 'notFound', key: 'app/404.html' });
  });

  it('lets the SPA router handle only app routes', () => {
    expect(APP_ROUTE_PATTERN.test('/')).toBe(true);
    expect(APP_ROUTE_PATTERN.test('/posts?delete=abc')).toBe(true);
    expect(APP_ROUTE_PATTERN.test('/compose')).toBe(true);
    expect(APP_ROUTE_PATTERN.test('/3hiz8afxa')).toBe(false);
    expect(APP_ROUTE_PATTERN.test('/postsx')).toBe(false);
  });
});

const NOT_FOUND_HTML = renderNotFoundPage('Long Tweet');

// The CloudFront Functions are built from the same module. Run the built
// code in a fresh JavaScript context, the way CloudFront would.

interface CfRequest {
  uri: string;
  method: string;
  querystring: Record<string, unknown>;
  headers: Record<string, { value: string }>;
}
interface CfResponse {
  statusCode: number;
  headers: Record<string, { value: string }>;
}

function runViewerRequest(
  uri: string,
  querystring: Record<string, unknown> = {},
  headers: CfRequest['headers'] = {},
): CfRequest | CfResponse {
  const handler = runInNewContext(`${viewerRequestCode(NOT_FOUND_HTML)}; handler;`) as (
    event: unknown,
  ) => CfRequest | CfResponse;
  return handler({
    request: { uri, method: 'GET', querystring, headers },
    viewer: { ip: '203.0.113.1' },
  });
}

function runViewerResponse(uri: string): CfResponse {
  const handler = runInNewContext(`${viewerResponseCode()}; handler;`) as (
    event: unknown,
  ) => CfResponse;
  return handler({
    request: { uri, method: 'GET', querystring: {}, headers: {} },
    response: { statusCode: 200, headers: {} },
  });
}

describe('CloudFront viewer-request function', () => {
  it('contains no import or export statements', () => {
    expect(routingModuleJs()).not.toMatch(/^\s*(export|import)\s/m);
    // CloudFront Functions are limited to 10 KB of code, 404 page included.
    expect(new TextEncoder().encode(viewerRequestCode(NOT_FOUND_HTML)).length).toBeLessThan(10_240);
  });

  it.each<[string, string]>([
    ['/', '/app/index.html'],
    ['/compose', '/app/index.html'],
    ['/posts', '/app/index.html'],
    ['/assets/index-abc.js', '/app/assets/index-abc.js'],
    ['/favicon.svg', '/app/favicon.svg'],
    ['/author.js', '/app/author.js'],
    ['/3hiz8afxa', '/posts/3hiz8afxa'],
  ])('rewrites %s to %s', (uri, expected) => {
    expect(runViewerRequest(uri)).toMatchObject({ uri: expected });
  });

  it.each([
    '/content/abc.json',
    '/posts/3hiz8afxa',
    '/app/index.html',
    '/app/admin.html',
    '/app/404.html',
    '/legacy/x.png',
    '/exports/a.zip',
    '/nope.txt',
    '/a/b/c',
  ])('answers %s with a generated 404 page, so S3 is never asked', (uri) => {
    const result = runViewerRequest(uri) as CfResponse & {
      body: { encoding: string; data: string };
      uri?: string;
    };
    expect(result.uri).toBeUndefined();
    expect(result.statusCode).toBe(404);
    expect(result.headers['content-type']).toEqual({ value: 'text/html; charset=utf-8' });
    expect(result.body).toEqual({ encoding: 'text', data: NOT_FOUND_HTML });
  });

  it('answers a trailing slash with a 301', () => {
    expect(runViewerRequest('/compose/')).toEqual({
      statusCode: 301,
      statusDescription: 'Moved Permanently',
      headers: { location: { value: '/compose' } },
    });
  });

  it('keeps the query string on the redirect, so the X callback survives /callback/', () => {
    const result = runViewerRequest('/callback/', {
      oauth_token: { value: 'tok%2Fen' },
      oauth_verifier: { value: 'ver' },
      flag: { value: '' },
      multi: { value: 'a', multiValue: [{ value: 'a' }, { value: 'b' }] },
    }) as CfResponse;
    expect(result.statusCode).toBe(301);
    expect(result.headers.location?.value).toBe(
      '/callback?oauth_token=tok%2Fen&oauth_verifier=ver&flag&multi=a&multi=b',
    );
  });

  it('serves the uptime fixture from posts/, like any post', () => {
    expect(runViewerRequest('/healthchk')).toMatchObject({ uri: '/posts/healthchk' });
  });

  it('overwrites a viewer-supplied client IP on writer API paths', () => {
    const request = runViewerRequest(
      '/api/auth/local/sign-in',
      {},
      {
        [CDN_VIEWER_IP_HEADER]: { value: '203.0.113.99' },
      },
    );
    expect(request).toMatchObject({ uri: '/api/auth/local/sign-in' });
    expect(request.headers[CDN_VIEWER_IP_HEADER]).toEqual({ value: '203.0.113.1' });
  });

  it('matches routeRequest for every case', () => {
    const cases = ['/', '/compose', '/3hiz8afxa', '/content/x', '/assets/a.js', '/x'];
    for (const uri of cases) {
      const route: Route = routeRequest(uri);
      const result = runViewerRequest(uri) as CfRequest;
      if (route.kind === 'app' || route.kind === 'file' || route.kind === 'post') {
        expect(result.uri).toBe(`/${route.key}`);
      } else {
        expect((result as unknown as CfResponse).statusCode).toBe(404);
      }
    }
  });
});

describe('CloudFront viewer-response function', () => {
  it.each(['/admin', '/admin/enroll', '/app/admin.html'])(
    'serves %s with no-store and noindex',
    (uri) => {
      const { headers } = runViewerResponse(uri);
      expect(headers['cache-control']).toEqual({ value: 'no-store' });
      expect(headers['x-robots-tag']).toEqual({ value: 'noindex, nofollow' });
    },
  );

  it('marks the uptime fixture noindex, like every post', () => {
    expect(runViewerResponse('/healthchk').headers['x-robots-tag']).toEqual({
      value: 'noindex, nofollow',
    });
    expect(runViewerResponse('/posts/healthchk').headers['x-robots-tag']).toEqual({
      value: 'noindex, nofollow',
    });
  });

  it('marks post pages noindex, whichever URI form it sees', () => {
    expect(runViewerResponse('/3hiz8afxa').headers['x-robots-tag']).toEqual({
      value: 'noindex, nofollow',
    });
    expect(runViewerResponse('/posts/3hiz8afxa').headers['x-robots-tag']).toEqual({
      value: 'noindex, nofollow',
    });
  });

  it('leaves the app and assets alone', () => {
    for (const uri of ['/', '/compose', '/app/index.html', '/assets/a.js', '/app/assets/a.js']) {
      expect(runViewerResponse(uri).headers['x-robots-tag']).toBeUndefined();
    }
  });
});

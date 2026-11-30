import { promises as fs } from 'node:fs';
import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import path from 'node:path';
import type { ViteDevServer } from 'vite';
import type { BlobStore } from './adapters/types';
import { POST_CACHE_CONTROL, RESPONSE_SECURITY_HEADERS, ROBOTS_NOINDEX } from '../shared/constants';
import { renderNotFoundPage } from '../shared/render/not-found-page';
import { ADMIN_INDEX_KEY, LEGACY_PREFIX, redirectLocation, routeRequest } from '../shared/routing';

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
};

function securityHeaders(res: ServerResponse): void {
  res.setHeader('Content-Security-Policy', RESPONSE_SECURITY_HEADERS.contentSecurityPolicy);
  res.setHeader('Referrer-Policy', RESPONSE_SECURITY_HEADERS.referrerPolicy);
  res.setHeader('X-Frame-Options', RESPONSE_SECURITY_HEADERS.frameOptions);
  res.setHeader('X-Content-Type-Options', RESPONSE_SECURITY_HEADERS.contentTypeOptions);
  res.setHeader('Permissions-Policy', RESPONSE_SECURITY_HEADERS.permissionsPolicy);
}

function send(
  res: ServerResponse,
  status: number,
  body: string | Uint8Array,
  headers: Record<string, string>,
) {
  securityHeaders(res);
  res.writeHead(status, headers);
  res.end(body);
}

type ApiListener = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;

interface SiteListenerOptions {
  blobs: Pick<BlobStore, 'get'>;
  siteName: string;
  readClientFile: (relative: string) => Promise<Uint8Array | null>;
  api: ApiListener;
  adminApi: ApiListener | null;
  vite?: ViteDevServer;
}

export function createSiteListener({
  blobs,
  siteName,
  readClientFile,
  api,
  adminApi,
  vite,
}: SiteListenerOptions): RequestListener {
  function sendNotFound(res: ServerResponse) {
    send(res, 404, renderNotFoundPage(siteName), {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-cache',
    });
  }

  return (req, res) => {
    void (async () => {
      // Route the raw path, exactly as CloudFront sees it: URL parsing would
      // resolve "/assets/../content/x" to "/content/x" before routing.
      const raw = req.url ?? '/';
      const queryStart = raw.indexOf('?');
      const rawPath = queryStart === -1 ? raw : raw.slice(0, queryStart);
      const rawQuery = queryStart === -1 ? '' : raw.slice(queryStart + 1);
      const url = new URL(raw, 'http://localhost');
      const route = routeRequest(rawPath);

      if (adminApi && /^\/api\/admin(?:-auth)?\//.test(rawPath)) return adminApi(req, res);
      if (route.kind === 'api') return api(req, res);

      if (route.kind === 'redirect') {
        return send(res, 301, '', { Location: redirectLocation(route.location, rawQuery) });
      }

      if (route.kind === 'app') {
        let html: string;
        if (vite) {
          const template = await fs.readFile(new URL('../web/index.html', import.meta.url), 'utf8');
          html = await vite.transformIndexHtml(url.pathname + url.search, template);
        } else {
          const file = route.key.slice('app/'.length);
          html = new TextDecoder().decode((await readClientFile(file)) ?? new Uint8Array());
        }
        return send(res, 200, html, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': route.key === ADMIN_INDEX_KEY ? 'no-store' : 'no-cache',
          ...(route.key === ADMIN_INDEX_KEY ? { 'X-Robots-Tag': ROBOTS_NOINDEX } : {}),
        });
      }

      if (route.kind === 'post') {
        const page = await blobs.get(route.key);
        if (!page) return sendNotFound(res);
        return send(res, 200, page, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': POST_CACHE_CONTROL,
          'X-Robots-Tag': ROBOTS_NOINDEX,
        });
      }

      if (route.kind === 'file' && route.key.startsWith(LEGACY_PREFIX)) {
        const body = await blobs.get(route.key);
        if (!body) return sendNotFound(res);
        return send(res, 200, body, {
          'Content-Type': CONTENT_TYPES[path.extname(route.key)] ?? 'application/octet-stream',
          'Cache-Control': 'public, max-age=86400',
        });
      }

      // In dev, /author.js is built from source on each request.
      if (route.kind === 'file' && route.key === 'app/author.js' && vite) {
        const { buildAuthorBundle } = await import('../../scripts/author-bundle');
        return send(res, 200, await buildAuthorBundle(), {
          'Content-Type': CONTENT_TYPES['.js'] ?? 'text/javascript',
          'Cache-Control': 'no-cache',
        });
      }

      if (route.kind === 'file' && !vite) {
        const relative = route.key.slice('app/'.length);
        const body = await readClientFile(relative);
        if (!body) return sendNotFound(res);
        const immutable = relative.startsWith('assets/');
        return send(res, 200, body, {
          'Content-Type': CONTENT_TYPES[path.extname(relative)] ?? 'application/octet-stream',
          'Cache-Control': immutable
            ? 'public, max-age=31536000, immutable'
            : 'public, max-age=300',
        });
      }

      // In dev, Vite serves source modules, /@vite/client and public files.
      if (vite) {
        return vite.middlewares(req, res, () => sendNotFound(res));
      }
      return sendNotFound(res);
    })().catch((error: unknown) => {
      console.error(error);
      if (!res.headersSent) send(res, 500, 'Internal error', { 'Content-Type': 'text/plain' });
      else res.end();
    });
  };
}

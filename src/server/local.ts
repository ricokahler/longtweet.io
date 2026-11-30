import { promises as fs } from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getRequestListener } from '@hono/node-server';
import { createAdminApp } from './admin/routes';
import { readLocalContent } from './admin/content';
import { createFsStorage } from './adapters/fs';
import { createApp, type RequestInfo, type RequestLike } from './app';
import { deriveSealingKey } from './auth/sealed';
import { noopInvalidator } from './cdn';
import { baseConfigFromEnv, type AppConfig } from './config';
import { createJsonLogger } from './logger';
import { MemoryRateLimiter } from './rate-limit';
import { createShutdown, DEFAULT_DRAIN_TIMEOUT_MS, Drain, trackFetch } from './lifecycle';
import { claimServerPid } from './server-pid';
import { runDeletionSweep } from './sweeper';
import { POST_CACHE_CONTROL, RESPONSE_SECURITY_HEADERS, ROBOTS_NOINDEX } from '../shared/constants';
import { renderNotFoundPage } from '../shared/render/not-found-page';
import { renderHealthFixture } from '../shared/render/health-fixture';
import {
  ADMIN_INDEX_KEY,
  HEALTH_FIXTURE_KEY,
  LEGACY_PREFIX,
  redirectLocation,
  routeRequest,
} from '../shared/routing';

// Local server for development and end-to-end tests. It plays the part of
// CloudFront + S3 + API Gateway + Lambda on one port:
//   /api/*          -> the same Hono app the Lambda runs (files under DATA_DIR)
//   everything else -> the shared routing module (src/shared/routing.ts),
//                      exactly like the CloudFront Function
//
//   npm run dev     Vite in middleware mode, with hot reload
//   npm start       serves the built app from dist/client (run npm run build first)

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

// Settings from .env (see .env.example), without overriding the shell's.
try {
  process.loadEnvFile(path.join(ROOT, '.env'));
} catch {
  // No .env file: defaults and the shell environment apply.
}

const dev = process.argv.includes('--dev');
const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '127.0.0.1';
const dataDir = path.resolve(process.env.DATA_DIR ?? path.join(ROOT, 'data'));
const clientDir = path.join(ROOT, 'dist', 'client');

const config: AppConfig = {
  ...baseConfigFromEnv(process.env),
  // Never report a deployed stage name from a local server.
  stage: 'local',
  limits: {
    ...baseConfigFromEnv(process.env).limits,
    // The end-to-end tests sign in many times from one address.
    ...(process.env.AUTH_ATTEMPTS_PER_WINDOW
      ? { authAttemptsPerWindow: Number(process.env.AUTH_ATTEMPTS_PER_WINDOW) }
      : {}),
    // The end-to-end tests use tiny export parts to exercise multi-part downloads.
    ...(process.env.EXPORT_PART_MAX_POSTS
      ? { exportPartMaxPosts: Number(process.env.EXPORT_PART_MAX_POSTS) }
      : {}),
  },
  x:
    process.env.X_CONSUMER_KEY && process.env.X_CONSUMER_SECRET
      ? { consumerKey: process.env.X_CONSUMER_KEY, consumerSecret: process.env.X_CONSUMER_SECRET }
      : null,
};

const SWEEP_INTERVAL_MS = Number(process.env.SWEEP_INTERVAL_MS) || 60_000;

type NodeBindings = { incoming: IncomingMessage };

function localRequestInfo(c: RequestLike): RequestInfo {
  const incoming = (c.env as Partial<NodeBindings> | undefined)?.incoming;
  return { ip: incoming?.socket.remoteAddress ?? 'unknown' };
}

const storage = createFsStorage(dataDir);
const logger = createJsonLogger({ stage: 'local' });
const enrollmentToken = process.env.ADMIN_ENROLLMENT_TOKEN;
const app = createApp({
  ...storage,
  config,
  rateLimiter: new MemoryRateLimiter(),
  cdn: noopInvalidator,
  logger,
  requestInfo: localRequestInfo,
  // Sign in with X state stays valid across restarts when a secret is set.
  ...(process.env.X_STATE_SECRET
    ? { stateKey: deriveSealingKey(process.env.X_STATE_SECRET, 'x-login-state') }
    : {}),
  // Like the Lambda's HeadObject: the fixture page is in storage.
  checkFixture: async () => (await storage.blobs.get(HEALTH_FIXTURE_KEY)) !== null,
});
// Work in flight is counted from the app's own promise, so a request whose
// client disconnects is still counted until the app is done with it.
const drain = new Drain();
const api = getRequestListener(trackFetch(app.fetch, drain));
const admin = enrollmentToken
  ? createAdminApp({
      kv: storage.kv,
      config: {
        origin: config.siteUrl ?? `http://localhost:${port}`,
        enrollmentToken: () => Promise.resolve(enrollmentToken),
        readContent: (now) => readLocalContent(storage.kv, now),
      },
      rateLimiter: new MemoryRateLimiter(),
      ip: (c) => localRequestInfo(c).ip,
      now: Date.now,
    })
  : null;
const adminApi = admin ? getRequestListener(trackFetch(admin.fetch, drain)) : null;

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

function sendNotFound(res: ServerResponse) {
  send(res, 404, renderNotFoundPage(config.siteName), {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-cache',
  });
}

async function readClientFile(relative: string): Promise<Uint8Array | null> {
  const file = path.join(clientDir, relative);
  if (!file.startsWith(clientDir + path.sep)) return null;
  try {
    return await fs.readFile(file);
  } catch {
    return null;
  }
}

type ViteServer = Awaited<ReturnType<typeof import('vite').createServer>>;

async function main() {
  // The data directory lock comes first: nothing is written to the
  // directory before this process holds it.
  let releasePid: () => void;
  try {
    releasePid = await claimServerPid(dataDir, port);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
  process.on('exit', () => releasePid());

  // What the deploy's custom resource does on AWS: write the uptime fixture
  // to posts/healthchk, where /healthchk reads it like any post. Only when
  // it changed, so restarts do not pile up versions of the same page.
  const fixture = renderHealthFixture(config.siteUrl ?? `http://${host}:${port}`, config.siteName);
  const stored = await storage.blobs.get(HEALTH_FIXTURE_KEY);
  if (!stored || new TextDecoder().decode(stored) !== fixture) {
    await storage.blobs.put(HEALTH_FIXTURE_KEY, fixture, {
      contentType: 'text/html; charset=utf-8',
      cacheControl: POST_CACHE_CONTROL,
    });
  }

  let vite: ViteServer | undefined;
  if (dev) {
    const { createServer } = await import('vite');
    vite = await createServer({
      configFile: path.join(ROOT, 'vite.config.ts'),
      server: { middlewareMode: true },
      appType: 'custom',
    });
  } else if (!(await readClientFile('index.html'))) {
    console.error('No built app in dist/client. Run "npm run build" first, or use "npm run dev".');
    process.exit(1);
  }

  const server = http.createServer((req, res) => {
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
          const template = await fs.readFile(path.join(ROOT, 'src/web/index.html'), 'utf8');
          html = await vite.transformIndexHtml(url.pathname + url.search, template);
        } else {
          const file = route.key.slice('app/'.length);
          html = new TextDecoder().decode((await readClientFile(file)) ?? new Uint8Array());
        }
        return send(res, 200, html, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache',
          ...(route.key === ADMIN_INDEX_KEY ? { 'X-Robots-Tag': ROBOTS_NOINDEX } : {}),
        });
      }

      if (route.kind === 'post') {
        const page = await storage.blobs.get(route.key);
        if (!page) return sendNotFound(res);
        return send(res, 200, page, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': POST_CACHE_CONTROL,
          'X-Robots-Tag': ROBOTS_NOINDEX,
        });
      }

      if (route.kind === 'file' && route.key.startsWith(LEGACY_PREFIX)) {
        const body = await storage.blobs.get(route.key);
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
  });

  server.listen(port, host, () => {
    console.log(
      `Long Tweet (${dev ? 'dev' : 'local'}) on http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`,
    );
    console.log(`Data directory: ${dataDir}`);
  });
  server.on('error', (error) => {
    console.error(error.message);
    releasePid();
    process.exit(1);
  });

  // Like the EventBridge schedule on AWS: finishes account deletions whose
  // owner did not come back. Errors are already in the sweep's log line.
  const sweeper = setInterval(() => {
    void drain
      .track(() => runDeletionSweep({ ...storage, cdn: noopInvalidator }, logger, 'local'))
      .catch(() => undefined);
  }, SWEEP_INTERVAL_MS);
  sweeper.unref();

  // Stop taking work, let what is in flight finish, then release the lock last.
  const shutdown = createShutdown({
    stopNewWork: () => {
      clearInterval(sweeper);
      server.close();
      server.closeIdleConnections();
    },
    drain,
    closeRest: () => vite?.close(),
    release: () => releasePid(),
    // The exit handler releases the lock if a path gives up waiting.
    exit: (code) => process.exit(code),
    drainTimeoutMs: Number(process.env.SHUTDOWN_TIMEOUT_MS) || DEFAULT_DRAIN_TIMEOUT_MS,
    log: (message) => console.log(message),
  });
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

void main();

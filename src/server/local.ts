import { promises as fs } from 'node:fs';
import http, { type IncomingMessage } from 'node:http';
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
import { POST_CACHE_CONTROL } from '../shared/constants';
import { renderHealthFixture } from '../shared/render/health-fixture';
import { HEALTH_FIXTURE_KEY } from '../shared/routing';
import { createSiteListener } from './site-listener';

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

  const server = http.createServer(
    createSiteListener({
      blobs: storage.blobs,
      siteName: config.siteName,
      readClientFile,
      api,
      adminApi,
      vite,
    }),
  );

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

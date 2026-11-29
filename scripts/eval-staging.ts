import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { chromium, type Browser, type BrowserContext } from '@playwright/test';
import { POST_CSP } from '../src/shared/render/post-page';

// Live eval: the real writer and reader journey against a deployed stage,
// through the real surface (a browser and CloudFront), checking state after
// every write. Nothing is faked; cleanup always runs.
//
//   LONGTWEET_EVAL_URL=https://d123.cloudfront.net npm run eval:staging
//
// Safety:
//  - LONGTWEET_EVAL_URL must be set explicitly; longtweet.io hosts are refused.
//  - Before any write, GET /api/config must report stage "staging"
//    (LONGTWEET_EVAL_STAGE overrides the expected stage, never to production).
//    That also catches a production cloudfront.net hostname.
//  - The browser may not leave the origin, and HTTP calls refuse redirects.
//  - The trace holds only allowlisted diagnostics: no password, token or
//    raw tool output.
// Writes a JSON trace to eval-results/.

/**
 * Keeps a browser context on one origin. Playwright routes only the first
 * URL of a redirect chain (the browser follows a fulfilled 3xx on its own,
 * unrouted), so every request is fetched here hop by hop with redirects off:
 * each Location is checked, and only the final response reaches the page. A
 * request for, or a redirect to, another origin is aborted.
 */
export async function guardOrigin(
  context: BrowserContext,
  origin: string,
  onBlocked: (origin: string) => void,
): Promise<void> {
  await context.route('**/*', async (route) => {
    const request = route.request();
    let url = new URL(request.url());
    let method = request.method();
    let postData = request.postDataBuffer() ?? undefined;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (url.origin !== origin) {
        onBlocked(url.origin);
        await route.abort('blockedbyclient');
        return;
      }
      const response = await route.fetch({
        url: url.href,
        method,
        postData,
        maxRedirects: 0,
      });
      const status = response.status();
      const location = response.headers().location;
      if (status < 300 || status >= 400 || !location) {
        await route.fulfill({ response });
        return;
      }
      url = new URL(location, url);
      // Like a browser: 303, and 301/302 after a POST, continue as GET.
      if (status === 303 || ((status === 301 || status === 302) && method === 'POST')) {
        method = 'GET';
        postData = undefined;
      }
    }
    await route.abort('failed');
  });
}

const MAX_REDIRECTS = 10;
const REFUSED_HOSTS = new Set(['longtweet.io', 'www.longtweet.io', 'api.longtweet.io']);
const PAGE_BUDGET_BYTES = 10 * 1024;
const POLL_INTERVAL_MS = 5_000;
const POLL_TIMEOUT_MS = 5 * 60_000;

type FailureClass =
  | 'config'
  | 'wrong-stage'
  | 'unreachable'
  | 'off-origin'
  | 'sign-up'
  | 'publish'
  | 'read-back'
  | 'content'
  | 'my-posts'
  | 'delete'
  | 'invalidation'
  | 'cleanup'
  | 'unexpected';

interface Step {
  name: string;
  ok: boolean;
  startedAt: string;
  durationMs: number;
  url?: string;
  status?: number;
  details?: Record<string, string | number | boolean | null>;
  /** Allowlisted only: a validator name, or an error class such as TimeoutError. */
  error?: string;
}

interface Trace {
  kind: 'longtweet-staging-eval';
  runId: string;
  baseUrl: string;
  expectedStage: string;
  startedAt: string;
  finishedAt?: string;
  result: 'pass' | 'fail';
  failureClass?: FailureClass;
  steps: Step[];
  validators: Record<string, { ok: boolean; expected?: unknown; actual?: unknown }>;
  blockedRequests: string[];
  cleanup: {
    attempted: boolean;
    ok: boolean;
    via?: 'session' | 'sign-in';
    status?: number;
    error?: string;
  };
}

/** An error whose message is safe to record (written by this script, never by a tool). */
class StepError extends Error {
  readonly failureClass: FailureClass;
  constructor(failureClass: FailureClass, message: string) {
    super(message);
    this.failureClass = failureClass;
  }
}

/** What may go into the trace for an error: our own messages, or just a class name. */
export function safeErrorText(error: unknown): string {
  if (error instanceof StepError) return error.message;
  if (error instanceof Error) return error.name || 'Error';
  return 'Error';
}

export function checkTarget(raw: string | undefined): URL {
  if (!raw) throw new StepError('config', 'LONGTWEET_EVAL_URL is not set');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new StepError('config', 'LONGTWEET_EVAL_URL is not a URL');
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (REFUSED_HOSTS.has(host)) {
    throw new StepError('config', `Refusing to run against production (${host}).`);
  }
  const local = host === 'localhost' || host === '127.0.0.1';
  if (url.protocol !== 'https:' && !local) {
    throw new StepError(
      'config',
      'LONGTWEET_EVAL_URL must use https (http is allowed only for localhost).',
    );
  }
  return new URL(url.origin);
}

export function expectedStage(env: NodeJS.ProcessEnv = process.env): string {
  const stage = env.LONGTWEET_EVAL_STAGE ?? 'staging';
  if (stage === 'production')
    throw new StepError('config', 'The eval never runs against production.');
  return stage;
}

/** fetch that never follows redirects: a 3xx is reported, not followed. */
async function originFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const response = await fetch(url, { ...init, redirect: 'manual' });
  if (response.status >= 300 && response.status < 400) {
    throw new StepError(
      'off-origin',
      `Unexpected redirect (${response.status}) from ${new URL(url).pathname}`,
    );
  }
  return response;
}

function chromiumPath(): string | undefined {
  if (process.env.PLAYWRIGHT_CHROMIUM_PATH) return process.env.PLAYWRIGHT_CHROMIUM_PATH;
  if (!process.env.CI && existsSync('/usr/bin/chromium')) return '/usr/bin/chromium';
  return undefined;
}

export async function runEval(base: URL, stage: string, outDir = 'eval-results'): Promise<Trace> {
  const runId = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}`;
  const trace: Trace = {
    kind: 'longtweet-staging-eval',
    runId,
    baseUrl: base.origin,
    expectedStage: stage,
    startedAt: new Date().toISOString(),
    result: 'fail',
    steps: [],
    validators: {},
    blockedRequests: [],
    cleanup: { attempted: false, ok: false },
  };
  const handle = `eval_${randomBytes(5).toString('hex')}`;
  const password = randomBytes(18).toString('base64url');
  const marker = `eval-marker-${randomBytes(6).toString('hex')}`;
  const title = `Long Tweet eval ${runId}`;
  const at = (p: string) => new URL(p, base).toString();
  // Objects, so values set inside step callbacks are visible afterwards.
  // The sign-up attempt is recorded before the click, so cleanup can recover
  // (by signing in with these credentials, kept only in memory) even if the
  // result was ambiguous. The password never goes into the trace.
  const account: { attempted: boolean; created: boolean; token: string | null } = {
    attempted: false,
    created: false,
    token: null,
  };
  const post: { id: string | null } = { id: null };
  let browser: Browser | undefined;

  async function step<T>(
    name: string,
    failureClass: FailureClass,
    work: (record: Step) => Promise<T>,
  ): Promise<T> {
    const started = Date.now();
    const record: Step = {
      name,
      ok: false,
      startedAt: new Date(started).toISOString(),
      durationMs: 0,
    };
    trace.steps.push(record);
    try {
      const value = await work(record);
      record.ok = true;
      return value;
    } catch (error) {
      record.error = safeErrorText(error);
      throw error instanceof StepError ? error : new StepError(failureClass, record.error);
    } finally {
      record.durationMs = Date.now() - started;
    }
  }

  function validate(name: string, ok: boolean, expected?: unknown, actual?: unknown): void {
    trace.validators[name] = { ok, expected, actual };
    if (!ok) throw new StepError('content', `${name} failed`);
  }

  try {
    await step('check the target reports the expected stage', 'wrong-stage', async (r) => {
      r.url = at('/api/config');
      const response = await originFetch(r.url);
      r.status = response.status;
      validate('config status', response.status === 200, 200, response.status);
      const config = (await response.json()) as { stage?: unknown };
      const actual = typeof config.stage === 'string' ? config.stage : null;
      r.details = { stage: actual };
      if (actual !== stage) {
        trace.validators['stage matches'] = { ok: false, expected: stage, actual };
        throw new StepError(
          'wrong-stage',
          `Refusing: the target reports stage "${String(actual)}"`,
        );
      }
      trace.validators['stage matches'] = { ok: true, expected: stage, actual };
    });

    browser = await chromium.launch({ executablePath: chromiumPath() });
    // No service workers: they could fetch outside the routing below.
    const context = await browser.newContext({ serviceWorkers: 'block' });
    await guardOrigin(context, base.origin, (origin) => trace.blockedRequests.push(origin));
    const page = await context.newPage();

    await step('open home page', 'unreachable', async (r) => {
      r.url = at('/');
      const response = await page.goto(r.url);
      r.status = response?.status();
      validate('home status', r.status === 200, 200, r.status);
      const csp = await page.locator('meta[http-equiv="Content-Security-Policy"]').count();
      validate('app CSP meta tag', csp === 1, 1, csp);
    });

    await step('sign up a throwaway local account', 'sign-up', async (r) => {
      r.url = at('/sign-in');
      await page.goto(r.url);
      await page.getByRole('link', { name: 'Create a local account' }).click();
      await page.getByLabel('Username').fill(handle);
      await page.getByLabel('Choose a password').fill(password);
      // Capture the sign-up response itself, so cleanup has the token even if
      // the page never navigates.
      const signUp = page.waitForResponse(
        (response) => new URL(response.url()).pathname === '/api/auth/local/sign-up',
      );
      account.attempted = true;
      await page.getByRole('button', { name: 'Create account' }).click();
      const response = await signUp;
      r.status = response.status();
      if (response.ok()) {
        account.created = true;
        const body = (await response.json()) as { token?: unknown };
        account.token = typeof body.token === 'string' ? body.token : null;
      }
      validate('sign-up status', response.status() === 201, 201, response.status());
      validate('session token received', account.token !== null, true, account.token !== null);
      await page.waitForURL(/\/compose$/, { timeout: 20_000 });
      r.details = { handle };
    });

    await step('compose, preview and publish', 'publish', async (r) => {
      await page.getByLabel('Title (optional)').fill(title);
      await page
        .getByLabel('Post', { exact: true })
        .fill(`## Heading ${marker}\n\nThis post checks the live publish path. **${marker}**`);
      await page.getByRole('tab', { name: 'Preview' }).click();
      const headings = await page.getByRole('heading', { name: `Heading ${marker}` }).count();
      validate('preview renders the heading', headings === 1, 1, headings);
      await page.getByRole('button', { name: 'Publish' }).click();
      await page
        .getByRole('dialog', { name: 'Publish this post?' })
        .getByRole('button', { name: 'Publish' })
        .click();
      await page.waitForURL(/\/[A-Za-z0-9_-]{9}$/, { timeout: 30_000 });
      post.id = new URL(page.url()).pathname.slice(1);
      r.url = page.url();
      r.details = { postId: post.id };
    });

    await step('read the page back through CloudFront', 'read-back', async (r) => {
      r.url = at(`/${post.id ?? ''}`);
      const response = await originFetch(r.url, { headers: { 'Accept-Encoding': 'identity' } });
      r.status = response.status;
      const body = new Uint8Array(await response.arrayBuffer());
      const html = new TextDecoder().decode(body);
      validate('post status', response.status === 200, 200, response.status);
      const contentType = response.headers.get('content-type') ?? '';
      validate('post content type', contentType.startsWith('text/html'), 'text/html', contentType);
      validate('post contains title', html.includes(title), true, html.includes(title));
      validate('post contains body marker', html.includes(marker), true, html.includes(marker));
      const csp = /Content-Security-Policy" content="([^"]*)"/.exec(html)?.[1] ?? null;
      validate('post CSP meta tag', csp === POST_CSP, POST_CSP, csp);
      const robotsMeta = html.includes('<meta name="robots" content="noindex, nofollow">');
      validate('post robots meta', robotsMeta, true, robotsMeta);
      const robotsHeader = response.headers.get('x-robots-tag');
      validate(
        'post X-Robots-Tag header',
        robotsHeader === 'noindex, nofollow',
        'noindex, nofollow',
        robotsHeader,
      );
      validate(
        'post size under 10 kB',
        body.length < PAGE_BUDGET_BYTES,
        `< ${PAGE_BUDGET_BYTES}`,
        body.length,
      );
      r.details = { bytes: body.length, cache: response.headers.get('x-cache') };
    });

    await step('see the author controls on the post page', 'content', async () => {
      const controls = page.getByRole('complementary', { name: 'This is your post' });
      await controls.waitFor({ state: 'visible', timeout: 10_000 });
      const visible = await controls.isVisible();
      validate('author controls visible', visible, true, visible);
    });

    await step('find the post in My posts', 'my-posts', async (r) => {
      r.url = at('/posts');
      await page.goto(r.url);
      const item = page.getByRole('link', { name: title }).first();
      await item.waitFor({ timeout: 15_000 });
      const count = await item.count();
      validate('post listed', count === 1, 1, count);
    });

    await step('delete the post from its page', 'delete', async (r) => {
      r.url = at(`/${post.id ?? ''}`);
      await page.goto(r.url);
      await page
        .getByRole('complementary', { name: 'This is your post' })
        .getByRole('button', { name: 'Delete' })
        .click();
      await page
        .getByRole('dialog', { name: 'Delete this post?' })
        .getByRole('button', { name: 'Delete post' })
        .click();
      await page.getByText('Your post is deleted').waitFor({ timeout: 15_000 });
    });

    await step('poll until the post URL answers 404', 'invalidation', async (r) => {
      r.url = at(`/${post.id ?? ''}`);
      const started = Date.now();
      let attempts = 0;
      let status = 0;
      while (Date.now() - started < POLL_TIMEOUT_MS) {
        attempts += 1;
        status = (await originFetch(r.url)).status;
        if (status === 404) break;
        await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
      }
      r.status = status;
      r.details = { attempts, secondsUntil404: Math.round((Date.now() - started) / 1000) };
      validate('deleted post answers 404', status === 404, 404, status);
    });

    trace.result = 'pass';
  } catch (error) {
    trace.result = 'fail';
    trace.failureClass = error instanceof StepError ? error.failureClass : 'unexpected';
  } finally {
    await cleanup();
    await browser?.close();
    trace.finishedAt = new Date().toISOString();
    mkdirSync(outDir, { recursive: true });
    const file = path.join(outDir, `staging-${runId}.json`);
    writeFileSync(file, `${JSON.stringify(trace, null, 2)}\n`);
    console.log(`Trace written to ${file}`);
  }
  return trace;

  /** Deletes the throwaway account, signing in again if the token was lost. */
  async function cleanup(): Promise<void> {
    if (!account.attempted) return;
    trace.cleanup.attempted = true;
    try {
      let token = account.token;
      trace.cleanup.via = 'session';
      if (!token) {
        // Ambiguous sign-up: find out by signing in with the same credentials.
        trace.cleanup.via = 'sign-in';
        const signIn = await originFetch(at('/api/auth/local/sign-in'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ handle, password }),
        });
        if (signIn.ok) {
          const body = (await signIn.json()) as { token?: unknown };
          token = typeof body.token === 'string' ? body.token : null;
        } else if (signIn.status === 401 && !account.created) {
          // The account was never created: nothing to clean up.
          trace.cleanup.ok = true;
          trace.cleanup.status = 401;
          return;
        }
      }
      if (!token) throw new StepError('cleanup', 'Could not get a session to delete the account');
      const headers = { Authorization: `Bearer ${token}` };
      let response = await originFetch(at('/api/me'), { method: 'DELETE', headers });
      // Deletion answers 202 while a publish is still settling; retry briefly.
      for (let i = 0; i < 12 && response.status === 202; i++) {
        await new Promise((resolve) => setTimeout(resolve, 5_000));
        response = await originFetch(at('/api/me'), { method: 'DELETE', headers });
      }
      trace.cleanup.status = response.status;
      const after = await originFetch(at('/api/me'), { headers });
      trace.cleanup.ok = response.status === 204 && after.status === 401;
      if (!trace.cleanup.ok) {
        trace.cleanup.error = `delete answered ${response.status}, then /api/me ${after.status}`;
      }
    } catch (error) {
      trace.cleanup.error = safeErrorText(error);
    }
    if (!trace.cleanup.ok && trace.result === 'pass') {
      trace.result = 'fail';
      trace.failureClass = 'cleanup';
    }
  }
}

async function main(): Promise<void> {
  if (!process.env.LONGTWEET_EVAL_URL) {
    console.log(
      'Skipping the staging eval: LONGTWEET_EVAL_URL is not set.\n' +
        'Set it to a deployed staging stack, for example LONGTWEET_EVAL_URL=https://d1234.cloudfront.net npm run eval:staging',
    );
    return;
  }
  let base: URL;
  let stage: string;
  try {
    base = checkTarget(process.env.LONGTWEET_EVAL_URL);
    stage = expectedStage();
  } catch (error) {
    console.error(safeErrorText(error));
    process.exit(2);
  }
  const trace = await runEval(base, stage);
  for (const s of trace.steps) {
    console.log(
      `${s.ok ? 'PASS' : 'FAIL'}  ${s.name} (${s.durationMs} ms)${s.error ? `: ${s.error}` : ''}`,
    );
  }
  console.log(
    `Cleanup: ${trace.cleanup.ok ? 'ok' : `not ok${trace.cleanup.error ? ` (${trace.cleanup.error})` : ''}`}`,
  );
  console.log(`Result: ${trace.result}${trace.failureClass ? ` (${trace.failureClass})` : ''}`);
  if (trace.result !== 'pass') process.exit(1);
}

if (process.argv[1]?.endsWith('eval-staging.ts')) {
  void main();
}

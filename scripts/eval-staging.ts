import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { chromium, type Browser, type Page } from '@playwright/test';
import { POST_CSP } from '../src/shared/render/post-page';

// Live eval: the real writer and reader journey against a deployed stack,
// through the real surface (browser + CloudFront), checking state after
// every write. Nothing is faked; cleanup always runs.
//
//   LONGTWEET_EVAL_URL=https://d123.cloudfront.net npm run eval:staging
//
// Writes a JSON trace to eval-results/. Refuses to run against longtweet.io.

const REFUSED_HOSTS = new Set(['longtweet.io', 'www.longtweet.io', 'api.longtweet.io']);
const PAGE_BUDGET_BYTES = 10 * 1024;
const POLL_INTERVAL_MS = 5_000;
const POLL_TIMEOUT_MS = 5 * 60_000;

type FailureClass =
  | 'config'
  | 'unreachable'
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
  details?: Record<string, unknown>;
  error?: string;
}

interface Trace {
  kind: 'longtweet-staging-eval';
  runId: string;
  baseUrl: string;
  startedAt: string;
  finishedAt?: string;
  result: 'pass' | 'fail' | 'skipped';
  failureClass?: FailureClass;
  steps: Step[];
  validators: Record<string, { ok: boolean; expected?: unknown; actual?: unknown }>;
  cleanup: { attempted: boolean; ok: boolean; status?: number; error?: string };
}

class StepError extends Error {
  readonly failureClass: FailureClass;
  constructor(failureClass: FailureClass, message: string) {
    super(message);
    this.failureClass = failureClass;
  }
}

export function checkTarget(raw: string | undefined): URL {
  if (!raw) throw new StepError('config', 'LONGTWEET_EVAL_URL is not set');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new StepError('config', `LONGTWEET_EVAL_URL is not a URL: ${raw}`);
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

function chromiumPath(): string | undefined {
  if (process.env.PLAYWRIGHT_CHROMIUM_PATH) return process.env.PLAYWRIGHT_CHROMIUM_PATH;
  if (!process.env.CI && existsSync('/usr/bin/chromium')) return '/usr/bin/chromium';
  return undefined;
}

export async function runEval(base: URL, outDir = 'eval-results'): Promise<Trace> {
  const runId = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}`;
  const trace: Trace = {
    kind: 'longtweet-staging-eval',
    runId,
    baseUrl: base.origin,
    startedAt: new Date().toISOString(),
    result: 'fail',
    steps: [],
    validators: {},
    cleanup: { attempted: false, ok: false },
  };
  const handle = `eval_${randomBytes(5).toString('hex')}`;
  const password = randomBytes(18).toString('base64url');
  const marker = `eval-marker-${randomBytes(6).toString('hex')}`;
  const title = `Long Tweet eval ${runId}`;
  const at = (p: string) => new URL(p, base).toString();
  let browser: Browser | undefined;
  // Set inside a step callback; an object so TypeScript does not narrow it to null.
  const session: { token: string | null } = { token: null };
  let postId: string | null = null;

  async function step<T>(
    name: string,
    failureClass: FailureClass,
    work: (record: Pick<Step, 'url' | 'status' | 'details'>) => Promise<T>,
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
      record.error = error instanceof Error ? error.message : String(error);
      throw error instanceof StepError ? error : new StepError(failureClass, record.error);
    } finally {
      record.durationMs = Date.now() - started;
    }
  }

  function validate(name: string, ok: boolean, expected?: unknown, actual?: unknown): void {
    trace.validators[name] = { ok, expected, actual };
    if (!ok)
      throw new Error(
        `${name} failed (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`,
      );
  }

  async function readSession(page: Page): Promise<string | null> {
    return page.evaluate(() => {
      const raw = window.localStorage.getItem('longtweet.session');
      return raw ? ((JSON.parse(raw) as { token?: string }).token ?? null) : null;
    });
  }

  try {
    browser = await chromium.launch({ executablePath: chromiumPath() });
    const page = await (await browser.newContext()).newPage();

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
      await page.getByRole('button', { name: 'Create account' }).first().click();
      await page.getByLabel('Handle').fill(handle);
      await page.getByLabel('Password').fill(password);
      await page.locator('form').getByRole('button', { name: 'Create account' }).click();
      await page.waitForURL(/\/compose$/, { timeout: 20_000 });
      session.token = await readSession(page);
      validate('session stored', session.token !== null, 'token', session.token ? 'token' : null);
      r.details = { handle };
    });

    await step('compose, preview and publish', 'publish', async (r) => {
      await page.getByLabel('Title').fill(title);
      await page
        .getByLabel('Your post')
        .fill(`## Heading ${marker}\n\nThis post checks the live publish path. **${marker}**`);
      await page.getByRole('tab', { name: 'Preview' }).click();
      validate(
        'preview renders the heading',
        (await page.getByRole('heading', { name: `Heading ${marker}` }).count()) === 1,
        1,
        await page.getByRole('heading', { name: `Heading ${marker}` }).count(),
      );
      page.once('dialog', (dialog) => void dialog.accept());
      await page.getByRole('button', { name: 'Publish' }).click();
      await page.waitForURL(/\/[A-Za-z0-9_-]{9}$/, { timeout: 30_000 });
      postId = new URL(page.url()).pathname.slice(1);
      r.url = page.url();
      r.details = { postId };
    });

    await step('read the page back through CloudFront', 'read-back', async (r) => {
      r.url = at(`/${postId ?? ''}`);
      const response = await fetch(r.url, { headers: { 'Accept-Encoding': 'identity' } });
      r.status = response.status;
      const body = new Uint8Array(await response.arrayBuffer());
      const html = new TextDecoder().decode(body);
      validate('post status', response.status === 200, 200, response.status);
      validate(
        'post content type',
        (response.headers.get('content-type') ?? '').startsWith('text/html'),
        'text/html',
        response.headers.get('content-type'),
      );
      validate('post contains title', html.includes(title), true, html.includes(title));
      validate('post contains body marker', html.includes(marker), true, html.includes(marker));
      validate(
        'post CSP meta tag',
        html.includes(`<meta http-equiv="Content-Security-Policy" content="${POST_CSP}">`),
        POST_CSP,
        /Content-Security-Policy" content="([^"]*)"/.exec(html)?.[1] ?? null,
      );
      const robotsMeta = html.includes('<meta name="robots" content="noindex, nofollow">');
      validate('post robots meta', robotsMeta, true, robotsMeta);
      validate(
        'post X-Robots-Tag header',
        response.headers.get('x-robots-tag') === 'noindex, nofollow',
        'noindex, nofollow',
        response.headers.get('x-robots-tag'),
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
      const controls = page.locator('#lt-author');
      await controls.waitFor({ state: 'visible', timeout: 10_000 });
      const visible = await controls.isVisible();
      validate('author controls visible', visible, true, visible);
    });

    await step('find the post in My posts', 'my-posts', async (r) => {
      r.url = at('/posts');
      await page.goto(r.url);
      const item = page.getByRole('link', { name: title }).first();
      await item.waitFor({ timeout: 15_000 });
      validate('post listed', (await item.count()) === 1, 1, await item.count());
    });

    await step('delete the post', 'delete', async () => {
      page.once('dialog', (dialog) => void dialog.accept());
      await page.getByRole('button', { name: 'Delete', exact: true }).first().click();
      await page.getByText('Post deleted.').waitFor({ timeout: 15_000 });
    });

    await step('poll until the post URL answers 404', 'invalidation', async (r) => {
      r.url = at(`/${postId ?? ''}`);
      const started = Date.now();
      let attempts = 0;
      let status = 0;
      while (Date.now() - started < POLL_TIMEOUT_MS) {
        attempts += 1;
        status = (await fetch(r.url, { redirect: 'manual' })).status;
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
    const token = session.token;
    if (token) {
      trace.cleanup.attempted = true;
      try {
        const response = await fetch(at('/api/me'), {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${token}` },
        });
        trace.cleanup.status = response.status;
        const after = await fetch(at('/api/me'), { headers: { Authorization: `Bearer ${token}` } });
        trace.cleanup.ok = response.status === 204 && after.status === 401;
        if (!trace.cleanup.ok)
          trace.cleanup.error = `delete ${response.status}, then /api/me ${after.status}`;
      } catch (error) {
        trace.cleanup.error = error instanceof Error ? error.message : String(error);
      }
      if (!trace.cleanup.ok && trace.result === 'pass') {
        trace.result = 'fail';
        trace.failureClass = 'cleanup';
      }
    }
    await browser?.close();
    trace.finishedAt = new Date().toISOString();
    mkdirSync(outDir, { recursive: true });
    const file = path.join(outDir, `staging-${runId}.json`);
    writeFileSync(file, `${JSON.stringify(trace, null, 2)}\n`);
    console.log(`Trace written to ${file}`);
  }
  return trace;
}

async function main(): Promise<void> {
  if (!process.env.LONGTWEET_EVAL_URL) {
    console.log(
      'Skipping the staging eval: LONGTWEET_EVAL_URL is not set.\n' +
        'Set it to a deployed stack, for example LONGTWEET_EVAL_URL=https://d1234.cloudfront.net npm run eval:staging',
    );
    return;
  }
  let base: URL;
  try {
    base = checkTarget(process.env.LONGTWEET_EVAL_URL);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }
  const trace = await runEval(base);
  for (const s of trace.steps)
    console.log(
      `${s.ok ? 'PASS' : 'FAIL'}  ${s.name} (${s.durationMs} ms)${s.error ? `: ${s.error}` : ''}`,
    );
  console.log(
    `Cleanup: ${trace.cleanup.ok ? 'ok' : `not ok${trace.cleanup.error ? ` (${trace.cleanup.error})` : ''}`}`,
  );
  console.log(`Result: ${trace.result}${trace.failureClass ? ` (${trace.failureClass})` : ''}`);
  if (trace.result !== 'pass') process.exit(1);
}

if (process.argv[1]?.endsWith('eval-staging.ts')) {
  void main();
}

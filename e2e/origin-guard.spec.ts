import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test } from '@playwright/test';
import { guardOrigin } from '../scripts/eval-staging';

// The live eval must never talk to anything but the staging origin, even
// when that origin redirects elsewhere. Two local origins stand in for
// staging and "somewhere else".

interface Origin {
  url: string;
  hits: string[];
  server: Server;
}

interface Answer {
  status: number;
  headers?: Record<string, string>;
  body?: string;
}

function startOrigin(
  handler: (path: string, other: () => string) => Answer,
  other: () => string,
): Promise<Origin> {
  const hits: string[] = [];
  const server = createServer((req, res) => {
    hits.push(req.url ?? '');
    const answer = handler(req.url ?? '/', other);
    res.writeHead(answer.status, { 'content-type': 'text/html; charset=utf-8', ...answer.headers });
    res.end(answer.body ?? '');
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({ url: `http://127.0.0.1:${port}`, hits, server });
    });
  });
}

let staging: Origin;
let elsewhere: Origin;

test.beforeAll(async () => {
  elsewhere = await startOrigin(
    () => ({ status: 200, body: '<title>elsewhere</title>' }),
    () => staging.url,
  );
  staging = await startOrigin(
    (path, other): Answer => {
      if (path === '/same') return { status: 302, headers: { location: '/landing' } };
      if (path === '/hop') return { status: 301, headers: { location: '/away' } };
      if (path === '/away') return { status: 302, headers: { location: `${other()}/stolen` } };
      if (path === '/sw.js') {
        return { status: 200, headers: { 'content-type': 'text/javascript' }, body: '' };
      }
      if (path === '/worker') {
        return {
          status: 200,
          body: `<title>worker</title><script>
            window.registered = navigator.serviceWorker.register('/sw.js')
              .then((registration) => (registration ? 'registered' : 'blocked'));
          </script>`,
        };
      }
      if (path === '/leaky') {
        return { status: 200, body: `<title>leaky</title><img src="${other()}/pixel.png">` };
      }
      return { status: 200, body: `<title>${path}</title>` };
    },
    () => elsewhere.url,
  );
});

test.afterAll(() => {
  staging.server.close();
  elsewhere.server.close();
});

test('follows same-origin redirects and refuses every hop that leaves the origin', async ({
  browser,
}) => {
  const context = await browser.newContext({ serviceWorkers: 'block' });
  const blocked: string[] = [];
  await guardOrigin(context, staging.url, (origin) => blocked.push(origin));
  const page = await context.newPage();

  // Same-origin hops are followed (here, by the guard itself).
  const same = await page.goto(`${staging.url}/same`);
  expect(same?.status()).toBe(200);
  await expect(page).toHaveTitle('/landing');
  expect(staging.hits).toEqual(['/same', '/landing']);

  // A two-hop chain whose second hop leaves: the first URL looks fine.
  await expect(page.goto(`${staging.url}/hop`)).rejects.toThrow();
  await expect(page.goto(`${elsewhere.url}/direct`)).rejects.toThrow();

  // A page that pulls in a resource from elsewhere.
  const leaky = await context.newPage();
  await leaky.goto(`${staging.url}/leaky`);
  await leaky.waitForLoadState('load');

  expect(elsewhere.hits).toEqual([]);
  expect(blocked).toEqual([elsewhere.url, elsewhere.url, elsewhere.url]);
  await context.close();
});

test('runs with service workers blocked', async ({ browser }) => {
  const context = await browser.newContext({ serviceWorkers: 'block' });
  await guardOrigin(context, staging.url, () => undefined);
  const page = await context.newPage();
  await page.goto(`${staging.url}/worker`);
  const outcome = await page.evaluate(
    () => (window as unknown as { registered: Promise<string> }).registered,
  );
  expect(outcome).toBe('blocked');
  expect(await page.evaluate(() => navigator.serviceWorker.getRegistrations())).toEqual([]);
  expect(context.serviceWorkers()).toEqual([]);
  expect(staging.hits).not.toContain('/sw.js');
  await context.close();
});

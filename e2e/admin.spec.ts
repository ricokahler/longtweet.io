import AxeBuilder from '@axe-core/playwright';
import { expect, test, type CDPSession } from '@playwright/test';
import { ADMIN_TEST_TOKEN, E2E_BASE_URL, E2E_PORT } from './env';

// Enrollment consumes a token for this server run.
test.describe.configure({ retries: 0 });

async function virtualPasskey(cdp: CDPSession) {
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  return authenticatorId;
}

test('owner enrolls and signs in with WebAuthn, then verifies to add another passkey', async ({
  page,
  context,
}) => {
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const first = await virtualPasskey(cdp);

  const landing = await page.goto('/admin/enroll');
  expect(landing?.headers()['x-robots-tag']).toBe('noindex, nofollow');
  const unauthenticated = await page.request.get('/api/admin/content');
  expect(unauthenticated.status()).toBe(401);
  expect(unauthenticated.headers()['cache-control']).toBe('no-store');

  await page.getByLabel('Enrollment token').fill(ADMIN_TEST_TOKEN);
  await page.getByRole('button', { name: 'Create passkey' }).click();
  await expect(page.getByText('Passkey enrolled.', { exact: false })).toBeVisible();
  const reused = await page.request.post('/api/admin-auth/enroll/options', {
    data: { token: ADMIN_TEST_TOKEN },
    headers: { Origin: E2E_BASE_URL },
  });
  expect(reused.status()).toBe(401);
  const wrongOrigin = await page.request.post('/api/admin-auth/sign-in/options', {
    headers: { Origin: 'https://elsewhere.example' },
  });
  expect(wrongOrigin.status()).toBe(400);

  const challenge = await page.request.post('/api/admin-auth/sign-in/options', {
    headers: { Origin: E2E_BASE_URL },
  });
  expect(challenge.ok()).toBe(true);
  const { id, options } = (await challenge.json()) as {
    id: string;
    options: Parameters<typeof PublicKeyCredential.parseRequestOptionsFromJSON>[0];
  };
  const other = `http://localhost:${E2E_PORT + 1}/`;
  await page.route(other, (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Other origin</title>' }),
  );
  await page.goto(other);
  const response = await page.evaluate(async (options) => {
    const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON(options);
    const credential = await navigator.credentials.get({ publicKey });
    if (!(credential instanceof PublicKeyCredential)) throw new Error('No passkey assertion');
    return credential.toJSON();
  }, options);
  const wrongClientData = await page.request.post(`${E2E_BASE_URL}/api/admin-auth/sign-in/verify`, {
    headers: { Origin: E2E_BASE_URL },
    data: { id, response },
  });
  expect(wrongClientData.status()).toBe(401);

  await page.goto('/admin');
  await page.getByRole('button', { name: 'Sign in with a passkey' }).click();
  await expect(page.getByRole('heading', { name: 'Admin dashboard' })).toBeVisible();
  await expect(page.getByText('1 of 5 passkeys registered.')).toBeVisible();

  await page.route('**/api/admin/passkeys/authorize', async (route) => {
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    await cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId: first });
    await virtualPasskey(cdp);
    await route.fulfill({ response });
  });
  await page.getByRole('button', { name: 'Add a passkey' }).click();
  await page.getByRole('button', { name: 'Create new passkey' }).click();
  await expect(page.getByText('Passkey added.')).toBeVisible();
  await expect(page.getByText('2 of 5 passkeys registered.')).toBeVisible();

  const bearer = await page.evaluate(() => {
    const token = sessionStorage.getItem('longtweet:admin-session');
    if (!token || localStorage.getItem('longtweet:admin-session')) {
      throw new Error('Expected the admin bearer only in sessionStorage');
    }
    return token;
  });
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('heading', { name: 'Admin sign-in' })).toBeVisible();
  expect(
    (
      await page.request.get('/api/admin/session', {
        headers: { Authorization: `Bearer ${bearer}` },
      })
    ).status(),
  ).toBe(401);
  // Exercise the data-filled panels with synthetic AWS responses. Sign-in
  // and content still go through the real server and its private routes.
  const start = Date.parse('2026-11-02T00:00:00Z');
  const hour = 60 * 60_000;
  await page.route(
    '**/api/admin/content',
    (route) =>
      route.fulfill({
        status: 503,
        json: { error: 'database_waking' },
      }),
    { times: 1 },
  );
  await page.route('**/api/admin/traffic/24h', (route) =>
    route.fulfill({
      json: {
        start,
        end: start + 24 * hour,
        period: hour,
        points: [
          { time: start, requests: 15, bytes: 5000, errors4xx: 0, errors5xx: 0 },
          { time: start + hour, requests: 27, bytes: 13000, errors4xx: 0.5, errors5xx: 0 },
        ],
      },
    }),
  );
  await page.route('**/api/admin/cost', (route) =>
    route.fulfill({
      json: {
        start: '2026-11-01',
        end: '2026-11-03',
        services: [{ service: 'Example AWS service', amount: 0.12, unit: 'USD' }],
      },
    }),
  );
  await page.route('**/api/admin/health', (route) =>
    route.fulfill({
      json: [{ name: 'example-alarm', state: 'OK', updatedAt: new Date(start).toISOString() }],
    }),
  );
  await page.getByRole('button', { name: 'Sign in with a passkey' }).click();
  await expect(page.getByRole('heading', { name: 'Admin dashboard' })).toBeVisible();
  await expect(page.getByText('Waking the database…')).toBeVisible();
  await expect(page.getByRole('img', { name: /^Active authors,/ })).toBeVisible();
  await expect(page.getByRole('img', { name: /^Requests,/ })).toBeVisible();
  await expect(page.getByText('Example AWS service')).toBeVisible();
  await expect(page.getByText('example-alarm')).toBeVisible();
  await page.getByText('View traffic data').click();

  await page.setViewportSize({ width: 320, height: 740 });
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
    const result = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
      .analyze();
    expect(result.violations, colorScheme).toEqual([]);
  }
});

test('public routes still serve while the owner API is unavailable', async ({ page }) => {
  let adminCalls = 0;
  await page.route('**/api/admin-auth/**', (route) => {
    adminCalls++;
    return route.fulfill({ status: 503, json: { error: 'database_unavailable' } });
  });
  await page.goto('/admin');
  await page.getByRole('button', { name: 'Sign in with a passkey' }).click();
  await expect(page.getByRole('alert')).toHaveText(
    'The owner database is temporarily unavailable. Try again in a moment.',
  );
  for (const route of [
    '/',
    '/compose',
    '/posts',
    '/sign-in',
    '/callback',
    '/about',
    '/privacy',
    '/terms',
    '/healthchk',
  ]) {
    expect((await page.goto(route))?.status(), route).toBe(200);
  }
  expect(adminCalls).toBe(1);
});

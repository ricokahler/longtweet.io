import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import type { SessionResponse } from '../src/shared/types';
import { E2E_BASE_URL } from './env';
import { signIn } from './fixtures';

// Sessions and accounts: what a page does when the account changes under it
// (another tab signs out or in), the Delete link of older post pages, a
// reader's single request, and sign in with X with X itself mocked.

let counter = 0;

async function createAccount(request: APIRequestContext): Promise<SessionResponse> {
  counter += 1;
  const response = await request.post('/api/auth/local/sign-up', {
    data: { handle: `s_${Date.now().toString(36)}_${counter}`, password: 'e2e password 123' },
  });
  expect(response.status()).toBe(201);
  return (await response.json()) as SessionResponse;
}

async function publishAs(
  request: APIRequestContext,
  session: SessionResponse,
  title: string,
): Promise<string> {
  const response = await request.post('/api/posts', {
    headers: { Authorization: `Bearer ${session.token}` },
    data: { title, markdown: `Body of ${title}.`, lang: 'en', uiLocale: 'en' },
  });
  expect(response.status()).toBe(201);
  return ((await response.json()) as { id: string }).id;
}

async function signedIn(page: Page, session: SessionResponse): Promise<void> {
  await page.goto('/');
  await signIn(page, session);
}

test('a late answer for the previous account never shows on My posts', async ({
  browser,
  request,
}) => {
  const first = await createAccount(request);
  const second = await createAccount(request);
  await publishAs(request, first, 'Post of the first account');
  await publishAs(request, second, 'Post of the second account');

  const context = await browser.newContext();
  const page = await context.newPage();
  await signedIn(page, first);
  // Hold the first account's list until after the switch.
  const gate: { release?: () => void } = {};
  const held = new Promise<void>((resolve) => {
    gate.release = resolve;
  });
  await page.route('**/api/posts', async (route) => {
    if (route.request().headers().authorization === `Bearer ${first.token}`) {
      await held;
      // The page may have aborted it by now.
      await route.continue().catch(() => undefined);
    } else {
      await route.continue();
    }
  });
  await page.goto('/posts');
  await expect(page.getByRole('heading', { name: 'My posts' })).toBeVisible();

  // Another tab signs in to the second account.
  const other = await context.newPage();
  await signedIn(other, second);
  await expect(page.locator('.postlist__title')).toHaveText(['Post of the second account']);

  gate.release?.();
  await page.waitForTimeout(500);
  await expect(page.locator('.postlist__title')).toHaveText(['Post of the second account']);
  await expect(page.getByText('Post of the first account')).toHaveCount(0);
  await context.close();
});

test('a loaded list is never shown under another account, not even for a moment', async ({
  browser,
  request,
}) => {
  const first = await createAccount(request);
  const second = await createAccount(request);
  await publishAs(request, first, 'Post of the first account');
  await publishAs(request, second, 'Post of the second account');

  const context = await browser.newContext();
  const page = await context.newPage();
  await signedIn(page, first);
  await page.goto('/posts');
  await expect(page.locator('.postlist__title')).toHaveText(['Post of the first account']);

  // The second account's list is held, so nothing can replace the first one's.
  const gate: { release?: () => void } = {};
  const held = new Promise<void>((resolve) => {
    gate.release = resolve;
  });
  await page.route('**/api/posts', async (route) => {
    await held;
    await route.continue().catch(() => undefined);
  });
  // Watch every change of the page: the first account's post must never be
  // on it together with the second account's name.
  await page.evaluate((handle) => {
    const seen: string[] = [];
    (window as unknown as { mixed: string[] }).mixed = seen;
    new MutationObserver(() => {
      const text = document.body.textContent;
      if (text.includes(handle) && text.includes('Post of the first account')) seen.push(text);
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
  }, second.user.handle);

  // Another tab signs in to the second account.
  const other = await context.newPage();
  await signedIn(other, second);
  await expect(page.getByText(`Signed in as ${second.user.handle}.`)).toBeVisible();
  await expect(page.locator('.postlist__title')).toHaveCount(0);
  await expect(page.getByText('Loading…')).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { mixed: string[] }).mixed)).toEqual([]);

  gate.release?.();
  await expect(page.locator('.postlist__title')).toHaveText(['Post of the second account']);
  expect(await page.evaluate(() => (window as unknown as { mixed: string[] }).mixed)).toEqual([]);
  await context.close();
});

/** The session this page's tab holds right now, from its storage. */
async function storedToken(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    const raw = localStorage.getItem('longtweet.session');
    return raw ? ((JSON.parse(raw) as { token?: string }).token ?? null) : null;
  });
}

test('account deletion stops when another account signs in between retries', async ({
  browser,
  request,
}) => {
  const first = await createAccount(request);
  const second = await createAccount(request);
  const context = await browser.newContext();
  const page = await context.newPage();
  await signedIn(page, first);
  await page.goto('/posts');
  await expect(page.getByText(`Signed in as ${first.user.handle}.`)).toBeVisible();

  // The other tab is open already, so switching accounts is one storage write.
  const other = await context.newPage();
  await other.goto('/');

  // Every DELETE /api/me, with the token it carried. The server deletes the
  // first account at once; the page is told "more to do, ask again in five
  // seconds", as a deletion done in slices would answer.
  const deletes: string[] = [];
  await page.route('**/api/me', async (route) => {
    if (route.request().method() !== 'DELETE') return route.continue();
    deletes.push(route.request().headers().authorization ?? '');
    await route.fetch();
    await route.fulfill({ status: 202, json: { retryAfterSeconds: 5 } });
  });
  await page.getByRole('button', { name: 'Delete my account' }).click();
  await page
    .getByRole('dialog', { name: 'Delete your account?' })
    .getByRole('button', { name: 'Delete account' })
    .click();
  await expect.poll(() => deletes.length).toBe(1);

  // Before the retry is due, the other tab signs in to the second account.
  await signIn(other, second);
  await expect(page.getByText(`Signed in as ${second.user.handle}.`)).toBeVisible();

  // The page says it stopped, and no retry went out, least of all with the
  // second account's token.
  await expect(page.getByRole('status').getByText('Another account signed in')).toContainText(
    'The account you chose to delete is still being deleted.',
  );
  // It stopped at once, not when the retry was due. Wait past that time too.
  await page.waitForTimeout(6000);
  expect(deletes).toEqual([`Bearer ${first.token}`]);

  // The second account is untouched and still signed in.
  expect(await storedToken(page)).toBe(second.token);
  const me = await request.get('/api/me', {
    headers: { Authorization: `Bearer ${second.token}` },
  });
  expect(me.status()).toBe(200);
  // The first account is gone.
  const firstMe = await request.get('/api/me', {
    headers: { Authorization: `Bearer ${first.token}` },
  });
  expect(firstMe.status()).toBe(401);
  await context.close();
});

test('a late end of the first account’s deletion never signs out the second', async ({
  browser,
  request,
}) => {
  const first = await createAccount(request);
  const second = await createAccount(request);
  const context = await browser.newContext();
  const page = await context.newPage();
  await signedIn(page, first);
  await page.goto('/posts');
  await expect(page.getByText(`Signed in as ${first.user.handle}.`)).toBeVisible();

  // The deletion request is held until the second account has signed in.
  const gate: { release?: () => void } = {};
  const held = new Promise<void>((resolve) => {
    gate.release = resolve;
  });
  const deletes: string[] = [];
  await page.route('**/api/me', async (route) => {
    if (route.request().method() !== 'DELETE') return route.continue();
    deletes.push(route.request().headers().authorization ?? '');
    await held;
    await route.continue();
  });
  await page.getByRole('button', { name: 'Delete my account' }).click();
  await page
    .getByRole('dialog', { name: 'Delete your account?' })
    .getByRole('button', { name: 'Delete account' })
    .click();
  await expect.poll(() => deletes.length).toBe(1);

  const other = await context.newPage();
  await signedIn(other, second);
  await expect(page.getByText(`Signed in as ${second.user.handle}.`)).toBeVisible();

  // Now the first account's deletion finishes. This tab moved on, so it
  // hears nothing of it: no message, no navigation, no sign-out.
  const answered = page.waitForResponse((r) => r.request().method() === 'DELETE');
  gate.release?.();
  await answered;
  await page.waitForTimeout(500);
  // Read once, not retried: a toast would leave by itself a few seconds later.
  expect((await page.getByRole('status').allTextContents()).join(' ')).not.toContain(
    'Account deleted',
  );
  // The second account stays signed in, on this page, in this tab.
  expect(await storedToken(page)).toBe(second.token);
  await expect(page).toHaveURL(/\/posts$/);
  await expect(page.getByText(`Signed in as ${second.user.handle}.`)).toBeVisible();
  expect(deletes).toEqual([`Bearer ${first.token}`]);
  const me = await request.get('/api/me', {
    headers: { Authorization: `Bearer ${second.token}` },
  });
  expect(me.status()).toBe(200);
  await context.close();
});

/** Holds every request `match` accepts until `release` is called. */
async function holdRequests(
  page: Page,
  url: string,
  match: (authorization: string, method: string) => boolean,
) {
  const gate: { release?: () => void } = {};
  const held = new Promise<void>((resolve) => {
    gate.release = resolve;
  });
  const seen: string[] = [];
  await page.route(url, async (route) => {
    const authorization = route.request().headers().authorization ?? '';
    if (!match(authorization, route.request().method())) return route.continue();
    seen.push(authorization);
    await held;
    await route.continue();
  });
  return { seen, release: () => gate.release?.() };
}

test('a late part of the first account’s download is never saved under the second', async ({
  browser,
  request,
}) => {
  const first = await createAccount(request);
  const second = await createAccount(request);
  await publishAs(request, first, 'Post of the first account');
  const context = await browser.newContext();
  const page = await context.newPage();
  await signedIn(page, first);
  await page.goto('/posts');
  await expect(page.getByText(`Signed in as ${first.user.handle}.`)).toBeVisible();
  const downloads: string[] = [];
  page.on('download', (download) => downloads.push(download.suggestedFilename()));

  // The first part is held until the second account has signed in.
  const exports = await holdRequests(page, '**/api/me/export*', () => true);
  await page.getByRole('button', { name: 'Download my posts' }).click();
  await expect.poll(() => exports.seen.length).toBe(1);
  const other = await context.newPage();
  await signedIn(other, second);
  await expect(page.getByText(`Signed in as ${second.user.handle}.`)).toBeVisible();

  // The first account's part comes back: it is not saved, and the tab says
  // it stopped.
  const answered = page.waitForResponse((r) => r.url().includes('/api/me/export'));
  exports.release();
  expect((await answered).status()).toBe(200);
  await expect(page.getByRole('status')).toContainText(
    'Another account signed in, so this tab stopped.',
  );
  await page.waitForTimeout(500);
  expect(downloads).toEqual([]);
  expect(exports.seen).toEqual([`Bearer ${first.token}`]);
  expect(await storedToken(page)).toBe(second.token);
  await context.close();
});

test('a late end of the first account’s post delete never sends the second to “deleted”', async ({
  browser,
  request,
}) => {
  const first = await createAccount(request);
  const second = await createAccount(request);
  const id = await publishAs(request, first, 'Post of the first account');
  await publishAs(request, second, 'Post of the second account');
  const context = await browser.newContext();
  const page = await context.newPage();
  await signedIn(page, first);

  // The delete is held until the second account has signed in.
  const deletes = await holdRequests(
    page,
    '**/api/posts/*',
    (_authorization, method) => method === 'DELETE',
  );
  await page.goto(`/posts?delete=${id}`);
  await page
    .getByRole('dialog', { name: 'Delete this post?' })
    .getByRole('button', { name: 'Delete post' })
    .click();
  await expect.poll(() => deletes.seen.length).toBe(1);
  const other = await context.newPage();
  await signedIn(other, second);
  await expect(page.getByText(`Signed in as ${second.user.handle}.`)).toBeVisible();

  // The first account's post is deleted, but this tab moved on: it stays on
  // the second account's list.
  const answered = page.waitForResponse((r) => r.request().method() === 'DELETE');
  deletes.release();
  expect((await answered).status()).toBe(204);
  await page.waitForTimeout(500);
  await expect(page).toHaveURL(/\/posts$/);
  expect(await page.getByRole('heading', { name: 'Your post is deleted' }).count()).toBe(0);
  await expect(page.getByText('Post of the second account')).toBeVisible();
  expect(deletes.seen).toEqual([`Bearer ${first.token}`]);
  expect((await request.get(`/${id}`)).status()).toBe(404);
  await context.close();
});

test('a late end of a delete on the post page never sends another account to “deleted”', async ({
  browser,
  request,
}) => {
  const first = await createAccount(request);
  const second = await createAccount(request);
  const id = await publishAs(request, first, 'Post of the first account');
  const context = await browser.newContext();
  const page = await context.newPage();
  await signedIn(page, first);
  await page.goto(`/${id}`);

  const deletes = await holdRequests(
    page,
    `**/api/posts/${id}`,
    (_authorization, method) => method === 'DELETE',
  );
  const controls = page.getByRole('complementary', { name: 'This is your post' });
  await controls.getByRole('button', { name: 'Delete' }).click();
  await page
    .getByRole('dialog', { name: 'Delete this post?' })
    .getByRole('button', { name: 'Delete post' })
    .click();
  await expect.poll(() => deletes.seen.length).toBe(1);
  const other = await context.newPage();
  await signedIn(other, second);
  // The controls leave the page at once.
  await expect(controls).toHaveCount(0);

  const answered = page.waitForResponse((r) => r.request().method() === 'DELETE');
  deletes.release();
  expect((await answered).status()).toBe(204);
  await page.waitForTimeout(500);
  await expect(page).toHaveURL(new RegExp(`/${id}$`));
  expect(deletes.seen).toEqual([`Bearer ${first.token}`]);
  await context.close();
});

test('the author controls leave the page when the author signs out in another tab', async ({
  browser,
  request,
}) => {
  const author = await createAccount(request);
  const id = await publishAs(request, author, 'Mine');
  const context = await browser.newContext();
  const page = await context.newPage();
  await signedIn(page, author);
  await page.goto(`/${id}`);
  const controls = page.getByRole('complementary', { name: 'This is your post' });
  await expect(controls).toBeVisible();

  const other = await context.newPage();
  await other.goto('/');
  await other.evaluate(() => localStorage.removeItem('longtweet.session'));
  await expect(controls).toHaveCount(0);
  await context.close();
});

test('the author controls leave an open page when the session runs out', async ({
  page,
  request,
}) => {
  const author = await createAccount(request);
  const id = await publishAs(request, author, 'Open for a while');
  await page.goto('/');
  // The same session, but with only a few seconds left.
  await page.evaluate((value) => localStorage.setItem('longtweet.session', JSON.stringify(value)), {
    ...author,
    expiresAt: new Date(Date.now() + 6_000).toISOString(),
  });
  await page.goto(`/${id}`);
  const controls = page.getByRole('complementary', { name: 'This is your post' });
  await expect(controls).toBeVisible();
  // Nothing else happens: no storage event, no focus change. Time passes.
  await expect(controls).toHaveCount(0, { timeout: 20_000 });
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Open for a while');
});

test('Delete reads the session again, and never sends another account’s token', async ({
  page,
  request,
}) => {
  const author = await createAccount(request);
  const someoneElse = await createAccount(request);
  const id = await publishAs(request, author, 'Keep me');
  await signedIn(page, author);
  await page.goto(`/${id}`);
  const controls = page.getByRole('complementary', { name: 'This is your post' });
  await controls.getByRole('button', { name: 'Delete' }).click();
  const dialog = page.getByRole('dialog', { name: 'Delete this post?' });
  await expect(dialog).toBeVisible();

  // The stored session changes to another account while the dialog is open.
  await page.evaluate(
    (value) => localStorage.setItem('longtweet.session', JSON.stringify(value)),
    someoneElse,
  );
  const deletes: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'DELETE') deletes.push(r.url());
  });
  await dialog.getByRole('button', { name: 'Delete post' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(controls).toHaveCount(0);
  expect(deletes).toEqual([]);
  expect((await request.get(`/${id}`)).status()).toBe(200);
});

test('the Delete link of older post pages, /posts?delete=<id>, asks and then deletes', async ({
  page,
  request,
}) => {
  const author = await createAccount(request);
  const id = await publishAs(request, author, 'Old page');
  await signedIn(page, author);

  await page.goto(`/posts?delete=${id}`);
  const dialog = page.getByRole('dialog', { name: 'Delete this post?' });
  await expect(dialog.getByRole('button', { name: 'Keep the post' })).toBeFocused();
  await dialog.getByRole('button', { name: 'Keep the post' }).click();
  await expect(dialog).toBeHidden();
  await expect(page).toHaveURL(/\/posts$/);
  expect((await request.get(`/${id}`)).status()).toBe(200);

  await page.goto(`/posts?delete=${id}`);
  await dialog.getByRole('button', { name: 'Delete post' }).click();
  await expect(page.getByRole('heading', { name: 'Your post is deleted' })).toBeVisible();
  expect((await request.get(`/${id}`)).status()).toBe(404);

  // A post that is gone, or not yours, says so instead.
  await page.goto(`/posts?delete=${id}`);
  await expect(page.getByRole('alert')).toContainText('That could not be found');
});

test('a cold load of a post page is exactly one request, for a reader and for an expired session', async ({
  browser,
  request,
}) => {
  const author = await createAccount(request);
  const id = await publishAs(request, author, 'One request');
  const url = `${E2E_BASE_URL}/${id}`;

  async function coldLoad(session?: SessionResponse): Promise<string[]> {
    const context = await browser.newContext();
    if (session) {
      // In storage before the first load, as it would be on a return visit.
      await context.addInitScript(
        (value) => localStorage.setItem('longtweet.session', JSON.stringify(value)),
        session,
      );
    }
    const page = await context.newPage();
    const requests: string[] = [];
    page.on('request', (r) => {
      if (!r.url().startsWith('data:')) requests.push(r.url());
    });
    await page.goto(url, { waitUntil: 'networkidle' });
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('One request');
    await expect(page.getByRole('complementary', { name: 'This is your post' })).toHaveCount(
      session && Date.parse(session.expiresAt) > Date.now() ? 1 : 0,
    );
    await context.close();
    return requests;
  }

  // A reader, with nothing in storage.
  expect(await coldLoad()).toEqual([url]);
  // The author, but the session ran out: still nothing but the page.
  const expired = { ...author, expiresAt: new Date(Date.now() - 60_000).toISOString() };
  expect(await coldLoad(expired)).toEqual([url]);
  // The author with a live session is the only one who loads the controls.
  expect(await coldLoad(author)).toEqual([url, `${E2E_BASE_URL}/author.js`]);
});

test('sign in with X: start, X, callback, signed in (X mocked)', async ({ page }) => {
  // This server has no X keys. The browser sees X switched on, and the app's
  // two X endpoints answer as if X had said yes.
  await page.route('**/api/config', async (route) => {
    const response = await route.fetch();
    const config = (await response.json()) as { signIn: Record<string, boolean> };
    await route.fulfill({ response, json: { ...config, signIn: { ...config.signIn, x: true } } });
  });
  await page.route('**/api/auth/x/start', (route) =>
    route.fulfill({
      json: {
        state: 'state-123',
        authorizeUrl: `${E2E_BASE_URL}/callback?oauth_token=tok&oauth_verifier=ver`,
      },
    }),
  );
  const user = { id: 'x-42', provider: 'x', handle: 'x_person', createdAt: '2026-11-29T00:00:00Z' };
  let sent: unknown = null;
  await page.route('**/api/auth/x/callback', async (route) => {
    sent = route.request().postDataJSON();
    await route.fulfill({
      json: {
        token: 'x'.repeat(43),
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        user,
      },
    });
  });
  await page.route('**/api/me', (route) => route.fulfill({ json: { user } }));

  await page.goto('/sign-in');
  await page.getByRole('button', { name: 'Continue with X' }).click();
  await expect(page).toHaveURL(/\/compose$/);
  expect(sent).toEqual({ state: 'state-123', oauthToken: 'tok', oauthVerifier: 'ver' });
  // An X account shows as @handle.
  await expect(page.getByRole('link', { name: 'My posts: @x_person' })).toBeVisible();

  // Canceling on X comes back with ?denied and changes nothing.
  await page.evaluate(() => localStorage.clear());
  await page.goto('/callback?denied=tok');
  await expect(page.getByRole('alert')).toContainText('You canceled on X, so nothing changed.');
  await expect(page.getByRole('link', { name: 'Back to sign in' })).toBeVisible();
});

import { readFileSync } from 'node:fs';
import http from 'node:http';
import { expect, test, type Download, type Page } from '@playwright/test';
import { strFromU8, unzipSync } from 'fflate';
import { POST_CSP } from '../src/shared/render/post-page';
import { E2E_BASE_URL, e2eDataDir } from './env';
import { LEGACY_BODY_HTML } from './fixtures';

// The writer's journey and the reader's view, against the real local server.

let counter = 0;
function uniqueHandle(): string {
  counter += 1;
  return `e2e_${Date.now().toString(36)}_${counter}`;
}

async function signUp(page: Page, handle = uniqueHandle()): Promise<string> {
  await page.goto('/sign-in');
  await page.getByRole('link', { name: 'Create a local account' }).click();
  await expect(page).toHaveURL(/mode=create/);
  await page.getByLabel('Username').fill(handle);
  await page.getByLabel('Choose a password').fill('e2e password 123');
  await page.getByRole('button', { name: 'Create account' }).click();
  await page.waitForURL(/\/compose$/);
  return handle;
}

async function publish(page: Page, title: string, body: string): Promise<string> {
  await page.goto('/compose');
  if (title) await page.getByLabel('Title (optional)').fill(title);
  await page.getByLabel('Post', { exact: true }).fill(body);
  await page.getByRole('button', { name: 'Publish' }).click();
  const dialog = page.getByRole('dialog', { name: 'Publish this post?' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Publish' }).click();
  await page.waitForURL(/\/[A-Za-z0-9_-]{9}$/);
  return new URL(page.url()).pathname.slice(1);
}

test('sign up, write with preview, publish, read the post, use the author controls, delete', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Write long. Share the link.');
  await expect(page.getByText('Free since 2020. No ads, no cookies, no trackers.')).toBeVisible();
  await page.getByRole('link', { name: 'Start writing' }).click();
  await expect(page).toHaveURL(/\/sign-in$/);

  const handle = await signUp(page);
  // A local account shows its plain username, never with an @.
  await expect(page.getByRole('link', { name: `My posts: ${handle}` })).toBeVisible();

  await page.getByLabel('Title (optional)').fill('My first long post');
  await page
    .getByLabel('Post', { exact: true })
    .fill('## A heading\n\nSome **bold** text and a [link](https://example.com).');
  await expect(page.getByTestId('draft-status')).toHaveText('Draft saved on this device');
  await expect(page.getByText('67 characters')).toBeVisible();

  await page.getByRole('tab', { name: 'Preview' }).click();
  await expect(page.getByRole('tab', { name: 'Preview' })).toHaveAttribute('aria-selected', 'true');
  const preview = page.getByRole('tabpanel');
  await expect(preview.getByRole('heading', { name: 'My first long post' })).toBeVisible();
  await expect(preview.getByRole('heading', { name: 'A heading' })).toBeVisible();
  await expect(preview.locator('strong')).toHaveText('bold');
  await expect(preview.getByText(`By ${handle} ·`)).toBeVisible();
  await expect(preview.getByRole('link', { name: 'link' })).toHaveAttribute(
    'rel',
    'noopener nofollow ugc',
  );
  // Arrow keys move between the tabs.
  await page.keyboard.press('ArrowLeft');
  await expect(page.getByRole('tab', { name: 'Write' })).toBeFocused();
  await expect(page.getByLabel('Post', { exact: true })).toBeVisible();

  // The draft survives a reload.
  await page.reload();
  await expect(page.getByLabel('Title (optional)')).toHaveValue('My first long post');

  // Publishing asks first; Keep writing changes nothing.
  await page.getByRole('button', { name: 'Publish' }).click();
  const dialog = page.getByRole('dialog', { name: 'Publish this post?' });
  await expect(dialog.getByRole('button', { name: 'Keep writing' })).toBeFocused();
  await dialog.getByRole('button', { name: 'Keep writing' }).click();
  await expect(dialog).toBeHidden();
  await page.getByRole('button', { name: 'Publish' }).click();
  await dialog.getByRole('button', { name: 'Publish' }).click();
  await page.waitForURL(/\/[A-Za-z0-9_-]{9}$/);
  const postId = new URL(page.url()).pathname.slice(1);

  // The post page: a static file with its own CSP, noindex and the author's controls.
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('My first long post');
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await expect(page.locator('meta[http-equiv="Content-Security-Policy"]')).toHaveAttribute(
    'content',
    POST_CSP,
  );
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute('content', 'noindex, nofollow');
  await expect(page.locator('.by')).toHaveText(new RegExp(`^By ${handle} · `));
  await expect(page.locator('.by a')).toHaveCount(0);
  const controls = page.getByRole('complementary', { name: 'This is your post' });
  await expect(controls).toBeVisible();
  await expect(controls.getByText(`${new URL(E2E_BASE_URL).host}/${postId}`)).toBeVisible();
  await expect(controls.getByRole('link', { name: 'Share on X' })).toHaveAttribute(
    'href',
    `https://x.com/intent/post?url=${E2E_BASE_URL}/${postId}`,
  );
  await expect(controls.getByRole('link', { name: 'Share on Bluesky' })).toHaveAttribute(
    'href',
    /^https:\/\/bsky\.app\/intent\/compose\?text=/,
  );
  await controls.getByRole('button', { name: 'Copy link' }).click();
  await expect(page.getByRole('status').getByText('Link copied')).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    `${E2E_BASE_URL}/${postId}`,
  );

  const response = await page.request.get(`/${postId}`);
  expect(response.status()).toBe(200);
  expect(response.headers()['x-robots-tag']).toBe('noindex, nofollow');
  expect((await response.body()).length).toBeLessThan(8 * 1024);

  // The draft was cleared after publishing.
  await page.goto('/compose');
  await expect(page.getByLabel('Title (optional)')).toHaveValue('');

  // Delete from the post page: the dialog focuses the safe choice first.
  await page.goto(`/${postId}`);
  await controls.getByRole('button', { name: 'Delete' }).click();
  const confirm = page.getByRole('dialog', { name: 'Delete this post?' });
  await expect(confirm.getByRole('button', { name: 'Keep the post' })).toBeFocused();
  await confirm.getByRole('button', { name: 'Delete post' }).click();
  await expect(page).toHaveURL(/\/posts\?deleted$/);
  await expect(page.getByRole('heading', { name: 'Your post is deleted' })).toBeVisible();
  expect((await page.request.get(`/${postId}`)).status()).toBe(404);
  await page.getByRole('link', { name: 'Back to my posts' }).click();
  await expect(page.getByRole('heading', { name: 'Nothing here yet' })).toBeVisible();
});

test('readers, and other signed-in people, never load the author controls', async ({
  page,
  browser,
}) => {
  await signUp(page);
  const url = `${E2E_BASE_URL}/${await publish(page, '', 'Hello readers.')}`;

  for (const asSomeoneElse of [false, true]) {
    const context = await browser.newContext();
    const reader = await context.newPage();
    if (asSomeoneElse) await signUp(reader);
    const scripts: string[] = [];
    reader.on('request', (request) => scripts.push(request.url()));
    await reader.goto(url);
    await expect(reader.getByText('Hello readers.')).toBeVisible();
    await expect(reader.locator('.lt-author')).toHaveCount(0);
    expect(scripts.filter((u) => u.endsWith('/author.js'))).toEqual([]);
    await context.close();
  }
});

test('quotes and tags in a title and a post stay text in a real browser', async ({
  page,
  browser,
}) => {
  // Quotes in text are written as they are (one byte each); only & < and >
  // are escaped there. The browser must still see nothing but text.
  const attack = `" onmouseover="x" '><script>window.hit=1</script><img src=x onerror="window.hit=2">`;
  const dialogue = `“Quoted,” she said. "Straight," he said. It's 'fine'.`;
  const body = [attack, dialogue, `\`${attack}\``, '```', attack, '```', `## ${attack}`].join(
    '\n\n',
  );
  await signUp(page);
  const url = `${E2E_BASE_URL}/${await publish(page, attack, body)}`;

  const context = await browser.newContext();
  const reader = await context.newPage();
  await reader.goto(url);
  await expect(reader.locator('h1')).toHaveText(attack);
  expect(await reader.title()).toBe(attack);
  const found = await reader.evaluate(() => ({
    hit: (window as unknown as { hit?: number }).hit ?? null,
    scripts: document.scripts.length,
    images: document.images.length,
    handlers: [...document.querySelectorAll('*')].flatMap((element) =>
      [...element.attributes].map((a) => a.name).filter((name) => name.startsWith('on')),
    ),
    article: document.querySelector('article')?.textContent ?? '',
  }));
  expect(found).toMatchObject({ hit: null, scripts: 1, images: 0, handlers: [] });
  expect(found.article).toContain(attack);
  expect(found.article).toContain(dialogue);
  await context.close();
});

test('my posts lists, downloads, keeps the draft, and signs out', async ({ page }) => {
  await signUp(page);
  await page.goto('/posts');
  await expect(page.getByRole('heading', { name: 'Nothing here yet' })).toBeVisible();
  await page.getByRole('link', { name: 'Write your first post' }).click();
  await expect(page).toHaveURL(/\/compose$/);

  for (const title of ['First post', 'Second post'])
    await publish(page, title, `Body of ${title}.`);
  await page.goto('/compose');
  await page.getByLabel('Post', { exact: true }).fill('An unfinished thought');
  await expect(page.getByTestId('draft-status')).toHaveText('Draft saved on this device');

  await page.goto('/posts');
  await expect(page.locator('.postlist__title')).toHaveText(['Second post', 'First post']);
  // No counts, anywhere.
  await expect(page.getByText(/\d+ posts?\b/)).toHaveCount(0);
  const draft = page.getByRole('region', { name: 'You have a draft' });
  await expect(draft).toContainText('“An unfinished thought”. Saved a moment ago on this device.');

  // The e2e server puts one post in each export part: two parts, downloaded
  // one after the other.
  const downloads: Download[] = [];
  page.on('download', (download) => downloads.push(download));
  await page.getByRole('button', { name: 'Download my posts' }).click();
  await expect.poll(() => downloads.length, { timeout: 20_000 }).toBe(2);
  expect(downloads.map((d) => d.suggestedFilename())).toEqual([
    expect.stringMatching(/^longtweet-e2e_.*-part-1\.zip$/),
    expect.stringMatching(/^longtweet-e2e_.*-part-2\.zip$/),
  ]);
  // Check what is inside, not just that files arrived.
  const files: Record<string, Uint8Array> = {};
  for (const download of downloads) {
    const part = unzipSync(new Uint8Array(readFileSync(await download.path())));
    expect(Object.keys(part)).toHaveLength(1);
    Object.assign(files, part);
  }
  const texts = Object.values(files).map((bytes) => strFromU8(bytes));
  expect(Object.keys(files)).toHaveLength(2);
  expect(
    Object.keys(files).every((name) => /^\d{4}-\d{2}-\d{2}-[A-Za-z0-9_-]{9}\.md$/.test(name)),
  ).toBe(true);
  for (const title of ['First post', 'Second post']) {
    const text = texts.find((t) => t.includes(`title: "${title}"`));
    expect(text, title).toBeDefined();
    expect(text).toContain('lang: "en"');
    const exported = new URL(/^url: "([^"]+)"$/m.exec(text ?? '')?.[1] ?? 'about:blank');
    expect(exported.origin).toBe(E2E_BASE_URL);
    expect(exported.pathname).toMatch(/^\/[A-Za-z0-9_-]{9}$/);
    expect(text?.trimEnd().endsWith(`Body of ${title}.`)).toBe(true);
  }

  await draft.getByRole('button', { name: 'Discard draft' }).click();
  await expect(draft).toHaveCount(0);

  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(`${E2E_BASE_URL}/`);
  await expect(page.getByRole('status').getByText('Signed out')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible();
});

test('wrong details show a field error that does not say which one was wrong', async ({ page }) => {
  await page.goto('/sign-in');
  await page.getByLabel('Username').fill('nobody_here');
  await page.getByLabel('Password').fill('not the password');
  await page.getByRole('button', { name: 'Sign in' }).click();
  const password = page.getByLabel('Password');
  await expect(password).toHaveAttribute('aria-invalid', 'true');
  await expect(password).toHaveAccessibleDescription(
    'That username and password do not match. Try again.',
  );
});

test('the language links switch the interface, live in the URL and stick', async ({ page }) => {
  await page.goto('/');
  const languages = page.getByRole('navigation', { name: 'Language' });
  await expect(languages.getByText('English')).toHaveAttribute('aria-current', 'true');
  await languages.getByRole('link', { name: 'Español' }).click();
  await expect(page).toHaveURL(/\/\?lang=es$/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(
    'Escribe largo. Comparte el enlace.',
  );
  await expect(page.locator('html')).toHaveAttribute('lang', 'es');
  await expect(page.getByRole('link', { name: 'Iniciar sesión' }).first()).toBeVisible();
  await expect(
    page.getByRole('navigation', { name: 'Idioma' }).getByText('Español'),
  ).toHaveAttribute('aria-current', 'true');
  // Without ?lang the last choice is kept on this device.
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(
    'Escribe largo. Comparte el enlace.',
  );
  await page.getByRole('link', { name: 'Privacidad' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Privacidad');
  await expect(page.getByText('Quienes leen o publican usan el sitio sin cookies.')).toBeVisible();
  // A shared language link works on its own.
  await page.goto('/about?lang=fr');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('À propos de Long Tweet');
});

test('the interface follows the browser language on a first visit', async ({ browser }) => {
  const context = await browser.newContext({ locale: 'pt-BR' });
  const page = await context.newPage();
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(
    'Escreva longo. Compartilhe o link.',
  );
  await context.close();
});

test('old-style 9-character URLs route to posts, with the X byline', async ({ request }) => {
  // The e2e server starts with a post shaped like a migrated 2020 post
  // (e2e/fixtures.ts), at the id of a real old link.
  const response = await request.get('/3hiz8afxa');
  expect(response.status()).toBe(200);
  const html = await response.text();
  expect(html).toContain(LEGACY_BODY_HTML);
  expect(html).toContain(
    'By <a href="https://x.com/ricokahler">@ricokahler</a> on X · <time datetime=2020-07-15>July 15, 2020</time>',
  );
  // A trailing slash redirects to the canonical URL.
  const slash = await request.get('/3hiz8afxa/', { maxRedirects: 0 });
  expect(slash.status()).toBe(301);
  expect(slash.headers().location).toBe('/3hiz8afxa');
});

test('unknown ids and raw storage paths get the 404 page in every language', async ({
  page,
  request,
}) => {
  const response = await page.goto('/zzzzzzzzz');
  expect(response?.status()).toBe(404);
  await expect(page.getByRole('heading', { name: 'We could not find that page' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'No encontramos esa página' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Go to the home page' })).toBeVisible();
  for (const path of [
    '/content/3hiz8afxa.json',
    '/posts/3hiz8afxa',
    '/app/index.html',
    '/nope/nope',
  ]) {
    expect((await request.get(path)).status(), path).toBe(404);
  }
});

test('warns before leaving while the latest words are not saved', async ({ page }) => {
  await signUp(page);
  // Chrome only shows the leave warning after a real user gesture, so type.
  await page.getByLabel('Post', { exact: true }).click();
  await page.keyboard.type('Unfinished thought');
  const dialog = new Promise<string>((resolve) => {
    page.once('dialog', (d) => {
      resolve(d.type());
      void d.accept();
    });
  });
  await page.close({ runBeforeUnload: true });
  expect(await dialog).toBe('beforeunload');
});

test('signed-out visitors are sent to sign in, then back to where they were', async ({
  page,
  request,
}) => {
  const handle = uniqueHandle();
  const created = await request.post('/api/auth/local/sign-up', {
    data: { handle, password: 'e2e password 123' },
  });
  expect(created.status()).toBe(201);

  await page.goto('/posts');
  await expect(page).toHaveURL(/\/sign-in\?next=%2Fposts$/);
  await page.getByLabel('Username').fill(handle);
  await page.getByLabel('Password').fill('e2e password 123');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page).toHaveURL(/\/posts$/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('My posts');

  // A next= that points off the site is ignored.
  await page.evaluate(() => window.localStorage.clear());
  await page.goto('/sign-in?next=https://evil.example/');
  await page.getByLabel('Username').fill(handle);
  await page.getByLabel('Password').fill('e2e password 123');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page).toHaveURL(/\/compose$/);
});

test('deleting the account asks first, then removes the posts and the sign-in', async ({
  page,
  request,
}) => {
  const handle = await signUp(page);
  const postPath = `/${await publish(page, '', 'A post that will go away with the account.')}`;
  expect((await request.get(postPath)).status()).toBe(200);

  await page.goto('/posts');
  await page.getByRole('button', { name: 'Delete my account' }).click();
  const dialog = page.getByRole('dialog', { name: 'Delete your account?' });
  // The safe choice has focus first, and Escape closes the dialog.
  await expect(dialog.getByRole('button', { name: 'Keep my account' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await page.getByRole('button', { name: 'Delete my account' }).click();
  await dialog.getByRole('button', { name: 'Delete account' }).click();
  await expect(page).toHaveURL(`${E2E_BASE_URL}/`);
  await expect(page.getByRole('status').getByText('Account deleted')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Sign in' }).first()).toBeVisible();

  expect((await request.get(postPath)).status()).toBe(404);
  const signIn = await request.post('/api/auth/local/sign-in', {
    data: { handle, password: 'e2e password 123' },
  });
  expect(signIn.status()).toBe(401);
  // The username is free again.
  const again = await request.post('/api/auth/local/sign-up', {
    data: { handle, password: 'e2e password 123' },
  });
  expect(again.status()).toBe(201);
});

test('raw paths are routed before any normalization, like at the edge', async () => {
  // Node's URL parsing would turn these into /content/... before routing;
  // the server must route the raw path, exactly as CloudFront does.
  for (const rawPath of [
    '/assets/../content/x.json',
    '/assets/%2e%2e/content/x.json',
    '/app/404.html',
    '/posts/3hiz8afxa',
  ]) {
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(`${E2E_BASE_URL}${rawPath}`, { path: rawPath }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.end();
    });
    expect(status, rawPath).toBe(404);
  }
});

test('the trailing-slash redirect keeps the query string (the X callback relies on it)', async ({
  request,
}) => {
  const response = await request.get('/callback/?oauth_token=abc&oauth_verifier=def', {
    maxRedirects: 0,
  });
  expect(response.status()).toBe(301);
  expect(response.headers().location).toBe('/callback?oauth_token=abc&oauth_verifier=def');
});

test('uptime checks: the health route and the fixture post page', async ({ request }) => {
  const health = await request.get('/api/health');
  expect(health.status()).toBe(200);
  expect(await health.json()).toEqual({ ok: true, stage: 'local' });
  // The server says it is using its data directory (the migration checks this).
  const pidFile = JSON.parse(readFileSync(`${e2eDataDir()}/.server.pid`, 'utf8')) as {
    pid: number;
    port: number;
    startedAt: string;
  };
  expect(pidFile.port).toBe(Number(new URL(E2E_BASE_URL).port));
  expect(() => process.kill(pidFile.pid, 0)).not.toThrow();
  expect(Date.parse(pidFile.startedAt)).not.toBeNaN();
  // The deep check reads the table and the fixture page: only ok or not.
  const deep = await request.get('/api/health?deep=1');
  expect(deep.status()).toBe(200);
  expect(await deep.text()).toBe('{"ok":true,"deep":"ok"}');
  const fixture = await request.get('/healthchk');
  expect(fixture.status()).toBe(200);
  expect(fixture.headers()['x-robots-tag']).toBe('noindex, nofollow');
  const html = await fixture.text();
  expect(html).toContain('longtweet-health-fixture');
  expect(html).toContain('<meta name="robots" content="noindex, nofollow">');
});

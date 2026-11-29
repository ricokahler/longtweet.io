import { expect, test, type Page } from '@playwright/test';
import { createFsStorage } from '../src/server/adapters/fs';
import { publishPost } from '../src/server/posts/store';
import { POST_CSP } from '../src/shared/render/post-page';
import { E2E_BASE_URL, e2eDataDir } from './env';

// The writer's journey and the reader's view, against the real local server.

let counter = 0;
function uniqueHandle(): string {
  counter += 1;
  return `e2e_${Date.now().toString(36)}_${counter}`;
}

async function signUp(page: Page, handle = uniqueHandle()): Promise<string> {
  await page.goto('/sign-in');
  await page.getByRole('button', { name: 'Create account' }).first().click();
  await page.getByLabel('Handle').fill(handle);
  await page.getByLabel('Password').fill('e2e password 123');
  await page.locator('form').getByRole('button', { name: 'Create account' }).click();
  await page.waitForURL(/\/compose$/);
  return handle;
}

test('sign up, write with preview, publish, read the post, see author controls, delete', async ({
  page,
}) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Write long. Share the link.');
  await page.getByRole('link', { name: 'Sign in to write' }).click();
  await expect(page).toHaveURL(/\/sign-in$/);

  const handle = await signUp(page);
  await expect(page.getByText(`Writing as @${handle}`)).toBeVisible();

  await page.getByLabel('Title').fill('My first long post');
  await page
    .getByLabel('Your post')
    .fill('## A heading\n\nSome **bold** text and a [link](https://example.com).');
  await expect(page.getByTestId('draft-status')).toHaveText('Draft saved on this device');
  await expect(page.getByText(/characters · up to 300,000/)).toBeVisible();

  await page.getByRole('tab', { name: 'Preview' }).click();
  const preview = page.getByRole('tabpanel');
  await expect(preview.getByRole('heading', { name: 'A heading' })).toBeVisible();
  await expect(preview.locator('strong')).toHaveText('bold');
  await expect(preview.getByRole('link', { name: 'link' })).toHaveAttribute(
    'rel',
    'noopener nofollow ugc',
  );

  // The draft survives a reload.
  await page.reload();
  await expect(page.getByLabel('Title')).toHaveValue('My first long post');

  page.once('dialog', (dialog) => {
    expect(dialog.type()).toBe('confirm');
    void dialog.accept();
  });
  await page.getByRole('button', { name: 'Publish' }).click();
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
  await expect(page.getByText(`@${handle}`)).toBeVisible();
  await expect(page.locator('#lt-author')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Share on X' })).toHaveAttribute(
    'href',
    /^https:\/\/x\.com\/intent\/post\?/,
  );
  await expect(page.getByRole('link', { name: 'Share on Bluesky' })).toHaveAttribute(
    'href',
    /^https:\/\/bsky\.app\/intent\/compose\?text=/,
  );

  const response = await page.request.get(`/${postId}`);
  expect(response.status()).toBe(200);
  expect(response.headers()['x-robots-tag']).toBe('noindex, nofollow');
  expect((await response.body()).length).toBeLessThan(10 * 1024);

  // The draft was cleared after publishing.
  await page.goto('/compose');
  await expect(page.getByLabel('Title')).toHaveValue('');

  // Delete from the post page: it hands off to My posts.
  await page.goto(`/${postId}`);
  page.once('dialog', (dialog) => void dialog.accept());
  await page.locator('#lt-author').getByRole('link', { name: 'Delete' }).click();
  await expect(page.getByText('Post deleted.')).toBeVisible();
  await expect(page).toHaveURL(/\/posts$/);
  expect((await page.request.get(`/${postId}`)).status()).toBe(404);
});

test('readers who are not the author do not see the author controls', async ({ page, browser }) => {
  await signUp(page);
  await page.getByLabel('Your post').fill('Hello readers.');
  page.once('dialog', (dialog) => void dialog.accept());
  await page.getByRole('button', { name: 'Publish' }).click();
  await page.waitForURL(/\/[A-Za-z0-9_-]{9}$/);
  const url = page.url();

  const reader = await browser.newPage();
  await reader.goto(url);
  await expect(reader.getByText('Hello readers.')).toBeVisible();
  await expect(reader.locator('#lt-author')).toBeHidden();
  await reader.close();
});

test('my posts lists, downloads and deletes my posts', async ({ page }) => {
  await signUp(page);
  for (const title of ['First post', 'Second post']) {
    await page.goto('/compose');
    await page.getByLabel('Title').fill(title);
    await page.getByLabel('Your post').fill(`Body of ${title}.`);
    page.once('dialog', (dialog) => void dialog.accept());
    await page.getByRole('button', { name: 'Publish' }).click();
    await page.waitForURL(/\/[A-Za-z0-9_-]{9}$/);
  }
  await page.goto('/posts');
  await expect(page.getByText('2 posts')).toBeVisible();
  const titles = page.locator('.post-item-title');
  await expect(titles).toHaveText(['Second post', 'First post']);

  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download all posts (.zip)' }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(/^longtweet-e2e_.*\.zip$/);

  page.once('dialog', (dialog) => void dialog.accept());
  await page.getByRole('button', { name: 'Delete', exact: true }).first().click();
  await expect(page.getByText('Post deleted.')).toBeVisible();
  await expect(titles).toHaveText(['First post']);
});

test('switching to Spanish translates the interface and sticks', async ({ page }) => {
  await page.goto('/');
  await page.getByLabel('Language').selectOption('es');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(
    'Escribe largo. Comparte el enlace.',
  );
  await expect(page.locator('html')).toHaveAttribute('lang', 'es');
  await expect(page.getByRole('link', { name: 'Iniciar sesión' }).first()).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(
    'Escribe largo. Comparte el enlace.',
  );
  await page.getByRole('link', { name: 'Privacidad' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Privacidad');
  await expect(page.getByText('No usamos cookies.')).toBeVisible();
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

test('old-style 9-character URLs route to posts', async ({ request }) => {
  // A post shaped like a migrated 2020 post, at the id of a real old link.
  const storage = createFsStorage(e2eDataDir());
  await publishPost(
    storage,
    { siteUrl: E2E_BASE_URL, siteName: 'Long Tweet' },
    {
      id: '3hiz8afxa',
      authorId: 'x-987520772',
      authorHandle: 'ricokahler',
      provider: 'x',
      title: 'longtweet.io: a use case for on-demand static site generation',
      lang: 'en',
      langSource: 'detected',
      uiLocale: 'en',
      createdAt: '2020-07-15T05:16:50.753Z',
      excerpt: 'How do you make a highly scalable, highly performant blogging service?',
      source: 'legacy-2020',
    },
    { markdown: '', bodyHtml: '<p>On-demand static site generation.</p>' },
  );
  const response = await request.get('/3hiz8afxa');
  expect(response.status()).toBe(200);
  const html = await response.text();
  expect(html).toContain('<p>On-demand static site generation.</p>');
  expect(html).toContain('<time datetime="2020-07-15T05:16:50.753Z">2020-07-15</time>');
  // A trailing slash redirects to the canonical URL.
  const slash = await request.get('/3hiz8afxa/', { maxRedirects: 0 });
  expect(slash.status()).toBe(301);
  expect(slash.headers().location).toBe('/3hiz8afxa');
});

test('unknown ids and raw storage paths get a friendly 404', async ({ page, request }) => {
  const response = await page.goto('/zzzzzzzzz');
  expect(response?.status()).toBe(404);
  await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Página no encontrada' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Back to the home page' })).toBeVisible();
  for (const path of [
    '/content/3hiz8afxa.json',
    '/posts/3hiz8afxa',
    '/app/index.html',
    '/nope/nope',
  ]) {
    expect((await request.get(path)).status(), path).toBe(404);
  }
});

test('warns before leaving with unpublished text', async ({ page }) => {
  await signUp(page);
  // Chrome only shows the leave warning after a real user gesture, so type.
  await page.getByLabel('Your post').click();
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

test('signed-out visitors are sent to sign in, then back', async ({ page }) => {
  await page.goto('/compose');
  await expect(page).toHaveURL(/\/sign-in\?next=%2Fcompose$/);
});

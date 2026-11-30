import { mkdirSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { SAMPLE_POSTS } from '../scripts/seed-posts';
import type { SessionResponse } from '../src/shared/types';

// npm run screenshots: home, compose, post and my posts at phone (390x844)
// and desktop (1440x900) sizes, saved to screenshots/.

const VIEWPORTS = [
  { name: 'mobile', width: 390, height: 844 },
  { name: 'desktop', width: 1440, height: 900 },
] as const;

test('capture screenshots', async ({ browser, request }) => {
  mkdirSync('screenshots', { recursive: true });

  const signUp = await request.post('/api/auth/local/sign-up', {
    data: { handle: 'rico_demo', password: 'screenshot password' },
  });
  expect(signUp.status()).toBe(201);
  const session = (await signUp.json()) as SessionResponse;
  const ids: string[] = [];
  for (const sample of [...SAMPLE_POSTS].reverse()) {
    const response = await request.post('/api/posts', {
      headers: { Authorization: `Bearer ${session.token}` },
      data: {
        title: sample.title,
        markdown: sample.markdown,
        lang: sample.lang,
        uiLocale: sample.uiLocale,
      },
    });
    expect(response.status()).toBe(201);
    ids.push(((await response.json()) as { id: string }).id);
  }
  const englishPost = ids.at(-1);

  for (const viewport of VIEWPORTS) {
    const context = await browser.newContext({ viewport, locale: 'en-US', colorScheme: 'light' });
    const page = await context.newPage();
    const shot = async (name: string) => {
      await page.waitForLoadState('networkidle');
      await page.screenshot({ path: `screenshots/${name}-${viewport.name}.png`, fullPage: false });
    };

    await page.goto('/');
    await shot('home');

    await signIn(page, session);
    await page.goto('/compose');
    await page.getByLabel('Title').fill('Notes from a long week');
    await page
      .getByLabel('Your post')
      .fill(
        'This week I finally wrote down why I keep coming back to long posts.\n\n## Why\n\nA thread is a conversation. A post is a **thought you finished**.\n\n- Write it once\n- Share the link\n- Done',
      );
    await expect(page.getByTestId('draft-status')).toHaveText('Draft saved on this device');
    await shot('compose');

    await page.goto(`/${englishPost ?? ''}`);
    await expect(page.locator('#lt-author')).toBeVisible();
    await shot('post');

    await page.goto('/posts');
    await expect(page.locator('.post-item')).toHaveCount(SAMPLE_POSTS.length);
    await shot('my-posts');

    await context.close();
  }
});

async function signIn(page: Page, session: SessionResponse): Promise<void> {
  await page.evaluate((value) => {
    window.localStorage.setItem(
      'longtweet.session',
      JSON.stringify({ token: value.token, expiresAt: value.expiresAt, user: value.user }),
    );
    window.localStorage.removeItem('longtweet.draft');
  }, session);
}

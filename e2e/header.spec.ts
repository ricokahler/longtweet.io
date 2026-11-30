import { expect, test, type Page } from '@playwright/test';
import { LOCALES } from '../src/shared/i18n';
import type { SessionResponse } from '../src/shared/types';
import { fixtureSession, signIn } from './fixtures';

// The signed-in masthead (design/DESIGN.md, "Masthead"): one line from 320px
// up, in every language. Below 420px the handle steps aside wherever "Write"
// is shown, and the footer links to My posts instead. Each width is also
// saved as a screenshot of the masthead, attached to the test's results.

const NARROW = [320, 360, 390];
// Rico's handle, and the longest an X handle can be (15 characters).
const HANDLES = ['ricokahler', 'abcdefghijklmno'];
const PAGES = ['/', '/posts', '/compose', '/about'];

function withHandle(session: SessionResponse, handle: string): SessionResponse {
  return { ...session, user: { ...session.user, handle } };
}

/** Where the masthead's parts sit, and whether anything scrolls sideways. */
async function masthead(page: Page) {
  return page.evaluate(() => {
    const box = (selector: string) => {
      const element = document.querySelector(selector);
      if (!element || getComputedStyle(element).display === 'none') return null;
      const { top, bottom, left, right } = element.getBoundingClientRect();
      return { top, bottom, left, right, middle: (top + bottom) / 2 };
    };
    return {
      wordmark: box('.masthead .wordmark'),
      nav: box('.masthead .nav'),
      handle: box('.masthead .nav__account'),
      write: box('.masthead .nav .btn'),
      height: document.querySelector('.masthead')?.getBoundingClientRect().height ?? 0,
      sideways: document.documentElement.scrollWidth > window.innerWidth,
    };
  });
}

for (const width of NARROW) {
  test(`the signed-in masthead is one line at ${width}px, in every language`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/');
    for (const handle of HANDLES) {
      await signIn(page, withHandle(fixtureSession(), handle));
      for (const locale of LOCALES) {
        for (const path of PAGES) {
          const label = `${handle}, ${locale}, ${path}`;
          await page.goto(`${path}?lang=${locale}`);
          await expect(page.locator('.masthead .nav'), label).toBeVisible();
          const parts = await masthead(page);
          // The nameplate and the navigation share one row.
          expect(parts.wordmark, label).not.toBeNull();
          expect(parts.nav, label).not.toBeNull();
          expect(
            Math.abs((parts.wordmark?.middle ?? 0) - (parts.nav?.middle ?? 0)),
            label,
          ).toBeLessThan(2);
          expect(parts.height, label).toBeLessThan(80);
          expect(parts.sideways, label).toBe(false);
          if (path === '/compose') {
            // No Write button here, so the handle fits and stays.
            expect(parts.write, label).toBeNull();
            expect(parts.handle, label).not.toBeNull();
          } else {
            expect(parts.write, label).not.toBeNull();
            expect(parts.handle, label).toBeNull();
          }
          // My posts is always one tap away: in the footer.
          await expect(page.locator('.footer__links a[href="/posts"]'), label).toBeVisible();
        }
      }
    }
    // What it looks like, at this width: My posts in English, Rico's handle.
    await signIn(page, fixtureSession());
    await page.goto('/posts?lang=en');
    await testInfo.attach(`masthead at ${width}px`, {
      body: await page.locator('.masthead').screenshot(),
      contentType: 'image/png',
    });
  });
}

test('from 420px up, the handle is back beside Write', async ({ page }) => {
  await page.goto('/');
  for (const width of [420, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    for (const handle of HANDLES) {
      await signIn(page, withHandle(fixtureSession(), handle));
      for (const locale of LOCALES) {
        const label = `${width}, ${handle}, ${locale}`;
        await page.goto(`/?lang=${locale}`);
        await expect(page.locator('.masthead .nav__account'), label).toBeVisible();
        const parts = await masthead(page);
        expect(parts.write, label).not.toBeNull();
        // Wide enough for both in any font only well above 420px; between,
        // a very wide font may still wrap the navigation, as designed.
        if (width >= 1280) {
          expect(
            Math.abs((parts.wordmark?.middle ?? 0) - (parts.nav?.middle ?? 0)),
            label,
          ).toBeLessThan(2);
        }
      }
    }
  }
});

test('an open tab follows sign-in, a switch of account and sign-out, with no reload', async ({
  browser,
  request,
}) => {
  const context = await browser.newContext({ viewport: { width: 360, height: 800 } });
  const page = await context.newPage();
  const other = await context.newPage();
  const myPostsInFooter = page.locator('.footer__links a[href="/posts"]');
  const account = page.locator('.masthead .nav__account');
  const write = page.locator('.masthead .nav .btn');

  // Signed out, on an app page. A marker shows the page is never reloaded.
  await page.goto('/about');
  await page.evaluate(() => Object.assign(window, { sameDocument: true }));
  await expect(page.locator('.masthead').getByRole('link', { name: 'Sign in' })).toBeVisible();
  await expect(myPostsInFooter).toHaveCount(0);

  // Signed in from another tab: Write, no handle beside it, and My posts in
  // the footer.
  const x = withHandle(fixtureSession(), 'abcdefghijklmno');
  await other.goto('/');
  await signIn(other, x);
  await expect(write).toBeVisible();
  await expect(account).toBeHidden();
  await expect(myPostsInFooter).toBeVisible();

  // On compose (no Write) the handle shows, clipped, with its whole name
  // for screen readers.
  await write.click();
  await expect(page).toHaveURL(/\/compose$/);
  await expect(account).toBeVisible();
  await expect(account).toHaveAccessibleName('My posts: @abcdefghijklmno');
  expect(
    await page
      .locator('.masthead .nav__handle')
      .evaluate((handle) => handle.scrollWidth > handle.clientWidth),
  ).toBe(true);

  // Another account signs in from the other tab: this tab follows.
  const response = await request.post('/api/auth/local/sign-up', {
    data: { handle: `hdr_${Date.now().toString(36)}`, password: 'e2e password 123' },
  });
  expect(response.status()).toBe(201);
  const local = (await response.json()) as SessionResponse;
  await signIn(other, local);
  await expect(account).toHaveAccessibleName(`My posts: ${local.user.handle}`);
  await expect(myPostsInFooter).toBeVisible();

  // Sign out in this tab, from My posts, reached through the footer.
  await myPostsInFooter.click();
  await expect(page).toHaveURL(/\/posts$/);
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.locator('.masthead').getByRole('link', { name: 'Sign in' })).toBeVisible();
  await expect(write).toHaveCount(0);
  await expect(myPostsInFooter).toHaveCount(0);
  expect(await page.evaluate(() => 'sameDocument' in window)).toBe(true);
  await context.close();
});

test('signed out, the footer has no My posts link', async ({ page }) => {
  await page.goto('/about');
  await expect(page.locator('.footer__links a[href="/about"]')).toBeVisible();
  await expect(page.locator('.footer__links a[href="/posts"]')).toHaveCount(0);
});

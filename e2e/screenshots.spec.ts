import { mkdirSync } from 'node:fs';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { DRAFT_EN, DRAFT_ES, fixtureSession, RICO_POST_ID, signIn } from './fixtures';

// npm run screenshots: the main screens at phone (390x844, 2x) and desktop
// (1440x900) sizes, light and dark, plus home and compose in Spanish. Saved
// to screenshots/<screen>.<phone|desktop>.<light|dark>.png, the same names
// as design/screens, so the two can be compared side by side. The data is
// shaped like the mockups: Rico's X account, five posts and a draft.

const VIEWPORTS = [
  { name: 'phone', viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 },
  { name: 'desktop', viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 },
] as const;
const SCHEMES = ['light', 'dark'] as const;

test('capture screenshots', async ({ browser }) => {
  test.setTimeout(240_000);
  mkdirSync('screenshots', { recursive: true });
  const session = fixtureSession();

  for (const size of VIEWPORTS) {
    for (const scheme of SCHEMES) {
      const suffix = `${size.name}.${scheme}`;
      const page = await newPage(browser, size, scheme);
      const shot = async (name: string) => {
        await page.evaluate(() => document.fonts.ready);
        await page.screenshot({ path: `screenshots/${name}.${suffix}.png` });
      };

      // Signed out.
      await page.goto('/?lang=en');
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      await shot('home');

      await page.goto('/sign-in');
      await expect(page.getByRole('button', { name: 'Continue with X' })).toBeVisible();
      await shot('sign-in');

      await page.goto(`/${RICO_POST_ID}`);
      await expect(page.locator('h1')).toBeVisible();
      await shot('post');

      // Signed in as Rico, with a draft.
      await signIn(page, session, DRAFT_EN);
      await page.goto('/compose');
      await expect(page.getByTestId('draft-status')).toHaveText('Draft saved on this device');
      await shot('compose-write');

      await page.getByRole('tab', { name: 'Preview' }).click();
      await expect(page.locator('.editor__preview .post-title')).toHaveText(DRAFT_EN.title);
      await shot('compose-preview');

      await page.goto(`/${RICO_POST_ID}`);
      await expect(page.getByRole('heading', { name: 'This is your post' })).toBeVisible();
      await shot('post-author');

      await page.goto('/posts');
      await expect(page.locator('.postlist__item')).toHaveCount(5);
      await expect(page.getByRole('heading', { name: 'You have a draft' })).toBeVisible();
      await shot('my-posts');

      // Spanish.
      await signIn(page, session, DRAFT_ES);
      await page.goto('/compose?lang=es');
      await expect(page.getByTestId('draft-status')).toHaveText(
        'Borrador guardado en este dispositivo',
      );
      await shot('compose-es');

      await page.evaluate(() => localStorage.removeItem('longtweet.session'));
      await page.goto('/?lang=es');
      await expect(page.getByRole('heading', { level: 1 })).toHaveText(
        'Escribe largo. Comparte el enlace.',
      );
      await shot('home-es');

      await page.context().close();
    }
  }

  // The signed-in masthead on narrow phones: one line, the handle left out
  // beside Write (design/DESIGN.md, "Masthead"). My posts at each width.
  for (const width of [320, 360, 390]) {
    for (const scheme of SCHEMES) {
      const size = { viewport: { width, height: 844 }, deviceScaleFactor: 2 };
      const page = await newPage(browser, size, scheme);
      await page.goto('/?lang=en');
      await signIn(page, session, DRAFT_EN);
      await page.goto('/posts');
      await expect(page.locator('.postlist__item')).toHaveCount(5);
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({ path: `screenshots/my-posts-${width}.phone.${scheme}.png` });
      await page.context().close();
    }
  }
});

async function newPage(
  browser: Browser,
  size: { viewport: { width: number; height: number }; deviceScaleFactor: number },
  scheme: (typeof SCHEMES)[number],
): Promise<Page> {
  const context = await browser.newContext({
    viewport: size.viewport,
    deviceScaleFactor: size.deviceScaleFactor,
    colorScheme: scheme,
    reducedMotion: 'reduce',
    locale: 'en-US',
  });
  return context.newPage();
}

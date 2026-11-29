import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import type { SessionResponse } from '../src/shared/types';
import { DRAFT_EN, seedRico, signIn } from './fixtures';

// Accessibility (design/DESIGN.md, "Focus and accessibility"): every page and
// state is checked with axe against WCAG 2.2 AA in light and dark, and for
// sideways scrolling at 320px wide and touch targets under 44px.

const SAMPLE_ID = 'a11ysampl';
const WCAG = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

let session: SessionResponse;

// Each check runs axe twice (light and dark) and resizes the page.
test.describe.configure({ timeout: 120_000 });

test.beforeAll(async () => {
  session = await seedRico(SAMPLE_ID);
});

/**
 * Switching the color scheme starts the 120ms color transitions: measure
 * once they have finished, not halfway through a fade.
 */
async function settled(page: Page): Promise<void> {
  await page.waitForFunction(() =>
    document.getAnimations().every((animation) => animation.playState !== 'running'),
  );
}

async function axe(page: Page, label: string): Promise<void> {
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });
    await settled(page);
    const results = await new AxeBuilder({ page }).withTags(WCAG).analyze();
    const problems = results.violations.map(
      (v) => `${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(' ')).join(', ')})`,
    );
    expect(problems, `${label}, ${colorScheme}`).toEqual([]);
  }
  await page.emulateMedia({ colorScheme: 'light' });
}

/** No sideways scroll at 320px, and every control at least 44px by 44px. */
async function layout(page: Page, label: string): Promise<void> {
  const original = page.viewportSize();
  await page.setViewportSize({ width: 320, height: 640 });
  const result = await page.evaluate(() => {
    const overflow = document.documentElement.scrollWidth - window.innerWidth;
    const small: string[] = [];
    for (const element of document.querySelectorAll<HTMLElement>(
      'a, button, input, select, textarea, summary',
    )) {
      const box = element.getBoundingClientRect();
      if (box.width === 0 || box.height === 0) continue;
      // Links inside a sentence are exempt (WCAG 2.5.8, inline exception).
      if (element.tagName === 'A' && getComputedStyle(element).display === 'inline') continue;
      if (element.classList.contains('skip-link')) continue;
      if (box.width < 43.5 || box.height < 43.5) {
        const name = (element.textContent || element.id || element.tagName).trim().slice(0, 30);
        small.push(`${name} ${Math.round(box.width)}x${Math.round(box.height)}`);
      }
    }
    return { overflow, small };
  });
  expect(result, label).toEqual({ overflow: 0, small: [] });
  if (original) await page.setViewportSize(original);
}

async function check(page: Page, label: string): Promise<void> {
  await page.evaluate(() => document.fonts.ready);
  await axe(page, label);
  await layout(page, label);
}

for (const path of ['/', '/sign-in', '/sign-in?mode=create', '/about', '/privacy', '/terms']) {
  test(`signed out: ${path}`, async ({ page }) => {
    await page.goto(path);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    // The sign-in forms appear once the site's settings have loaded.
    if (path.startsWith('/sign-in')) await expect(page.getByLabel('Username')).toBeVisible();
    await check(page, path);
  });
}

test('sign-in with a field error under the password', async ({ page }) => {
  await page.goto('/sign-in');
  await page.getByLabel('Username').fill('nobody_here');
  await page.getByLabel('Password').fill('wrong password');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByLabel('Password')).toHaveAttribute('aria-invalid', 'true');
  await expect(page.getByLabel('Password')).toBeFocused();
  await check(page, 'sign-in with a field error');
});

test('compose: write, preview, the publish dialog and a failed publish', async ({ page }) => {
  await page.goto('/');
  await signIn(page, session, DRAFT_EN);
  await page.goto('/compose');
  await expect(page.getByTestId('draft-status')).toHaveText('Draft saved on this device');
  await page.getByText('Formatting help').click();
  await check(page, 'compose, write');

  await page.getByRole('tab', { name: 'Preview' }).click();
  await check(page, 'compose, preview');

  await page.getByRole('button', { name: 'Publish' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await axe(page, 'compose, publish dialog');

  await page.route('**/api/posts', (route) =>
    route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"internal"}' }),
  );
  await page.getByRole('dialog').getByRole('button', { name: 'Publish' }).click();
  await expect(page.getByRole('alert')).toContainText('We could not publish your post');
  await check(page, 'compose, failed publish');
});

test('my posts: the list with a draft, the empty state, the account dialog, deleted', async ({
  page,
}) => {
  await page.goto('/');
  await signIn(page, session, DRAFT_EN);
  await page.goto('/posts');
  await expect(page.locator('.postlist__item')).toHaveCount(5);
  await check(page, 'my posts');

  await page.getByRole('button', { name: 'Delete my account' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await axe(page, 'delete account dialog');
  await page.keyboard.press('Escape');

  await page.goto('/posts?deleted');
  await expect(page.getByRole('heading', { name: 'Your post is deleted' })).toBeVisible();
  await check(page, 'post deleted');

  await page.route('**/api/posts', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '{"posts":[]}' }),
  );
  await page.goto('/posts');
  await expect(page.getByRole('heading', { name: 'Nothing here yet' })).toBeVisible();
  await check(page, 'my posts, empty');
});

test('a post page as a reader and as its author, the 404 page, and the toast', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto(`/${SAMPLE_ID}`);
  await expect(page.locator('h1')).toBeVisible();
  await check(page, 'post, reader');

  await signIn(page, session);
  await page.goto(`/${SAMPLE_ID}`);
  const controls = page.getByRole('complementary', { name: 'This is your post' });
  await expect(controls).toBeVisible();
  await check(page, 'post, author');

  // The link box clips what sticks out, so Copy link draws its ring inside.
  const copy = controls.getByRole('button', { name: 'Copy link' });
  await copy.focus();
  expect(
    await copy.evaluate((button) => [
      button.matches(':focus-visible'),
      getComputedStyle(button).outlineOffset,
    ]),
  ).toEqual([true, '-4px']);

  await copy.click();
  await expect(page.getByText('Link copied')).toBeVisible();
  await axe(page, 'post, toast');

  await controls.getByRole('button', { name: 'Delete' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await axe(page, 'post, delete dialog');

  await page.goto('/zzzzzzzzz');
  await check(page, '404');
});

test('sign in with X switched on, and every state of the X callback page', async ({ page }) => {
  // This server has no X keys; the browser sees X switched on.
  await page.route('**/api/config', async (route) => {
    const response = await route.fetch();
    const config = (await response.json()) as { signIn: Record<string, boolean> };
    await route.fulfill({ response, json: { ...config, signIn: { ...config.signIn, x: true } } });
  });
  await page.goto('/sign-in');
  await expect(page.getByRole('button', { name: 'Continue with X' })).toBeVisible();
  await expect(page.getByLabel('Username')).toBeVisible();
  await check(page, 'sign-in with X');

  // Working: the callback's answer is held until the check is done.
  const gate: { release?: () => void } = {};
  const held = new Promise<void>((resolve) => {
    gate.release = resolve;
  });
  await page.route('**/api/auth/x/callback', async (route) => {
    await held;
    await route.abort().catch(() => undefined);
  });
  await page.evaluate(() =>
    localStorage.setItem('longtweet.x-state', JSON.stringify({ state: 's', next: '/compose' })),
  );
  await page.goto('/callback?oauth_token=t&oauth_verifier=v');
  await expect(page.getByText('Finishing sign in with X…')).toBeVisible();
  await check(page, 'X callback, working');
  gate.release?.();
  await expect(page.getByRole('alert')).toContainText('Sign in with X did not finish');
  await check(page, 'X callback, failed');

  await page.goto('/callback?denied=t');
  await expect(page.getByRole('alert')).toContainText('You canceled on X');
  await check(page, 'X callback, canceled');
});

test('the skip link keeps its contrast when hovered', async ({ page }) => {
  await page.goto('/');
  await page.keyboard.press('Tab');
  const skip = page.getByRole('link', { name: 'Skip to content' });
  await expect(skip).toBeFocused();
  await skip.hover();
  await axe(page, 'skip link, focused and hovered');
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });
    await settled(page);
    const [color, onInk] = await skip.evaluate((link) => [
      getComputedStyle(link).color,
      getComputedStyle(document.body).getPropertyValue('--on-ink').trim(),
    ]);
    const probe = await page.evaluate((value) => {
      const span = document.createElement('span');
      span.style.color = value;
      document.body.append(span);
      const rgb = getComputedStyle(span).color;
      span.remove();
      return rgb;
    }, onInk);
    expect(color, colorScheme).toBe(probe);
  }
});

test('reduced motion switches motion off', async ({ browser }) => {
  const context = await browser.newContext({ reducedMotion: 'reduce' });
  const page = await context.newPage();
  await page.goto('/');
  const duration = await page.evaluate(() =>
    getComputedStyle(document.documentElement).getPropertyValue('--duration').trim(),
  );
  expect(parseFloat(duration)).toBe(0);
  const transition = await page
    .getByRole('link', { name: 'Start writing' })
    .evaluate((element) => getComputedStyle(element).transitionDuration);
  expect(transition.split(',').every((value) => parseFloat(value) <= 0.001)).toBe(true);
  await context.close();
});

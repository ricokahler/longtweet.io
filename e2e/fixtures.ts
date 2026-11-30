import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { SAMPLE_POSTS } from '../scripts/seed-posts';
import type { Storage } from '../src/server/adapters/types';
import { createSession } from '../src/server/auth/sessions';
import { publishPost } from '../src/server/posts/store';
import { renderMarkdown } from '../src/shared/render/markdown';
import { excerptFromHtml } from '../src/shared/render/text';
import type { PostRecord, SessionResponse, UserRecord } from '../src/shared/types';
import { e2eDataDir } from './env';

// Data the e2e server starts with. It is written by the server's own
// process (e2e/serve.ts) while it holds the data directory's lock: one
// process per data directory, so the tests never write there themselves.
// Besides a migrated 2020 post, it is shaped like the design mockups, for
// the screenshots and the accessibility checks: Rico's X account, posts
// with fixed dates and ids, and a session for that account, which the
// server leaves in its data directory for the tests to read.

/**
 * Rico's X account. Its id is a fixture id, not his real one, so the
 * migrated post (LEGACY_POST, which carries the real one) is not on his list.
 */
export const RICO: UserRecord = {
  id: 'x-100000001',
  provider: 'x',
  providerId: '100000001',
  handle: 'ricokahler',
  createdAt: '2020-07-15T05:00:00.000Z',
};

/** Rico's long 2020 post: the post page of the screenshots and the axe checks. */
export const RICO_POST_ID = 'r7d4kq2vn';

/** Where the e2e server leaves Rico's session, in its own data directory. */
export const FIXTURE_SESSION_FILE = '.e2e-session.json';

const MY_POSTS: { id: string; title: string; lang: string; createdAt: string; markdown: string }[] =
  [
    {
      id: '8hq2mzp1d',
      title: 'How to run your own copy of Long Tweet',
      lang: 'en',
      createdAt: '2026-11-18T10:00:00.000Z',
      markdown: 'Long Tweet is open source. Here is how to run your own copy.',
    },
    {
      id: 'k2m8vq4tz',
      title: 'Long Tweet ahora habla español',
      lang: 'es',
      createdAt: '2026-11-12T10:00:00.000Z',
      markdown: 'La interfaz ahora también está disponible en español.',
    },
    {
      id: 'w7c3nd9xa',
      title: 'Why this site has no cookie banner',
      lang: 'en',
      createdAt: '2026-10-30T10:00:00.000Z',
      markdown: 'Because it has no cookies.',
    },
    {
      id: 'p4t9bx2rj',
      title: '',
      lang: 'en',
      createdAt: '2026-10-02T10:00:00.000Z',
      markdown:
        'Small fix today: very long links in posts now wrap on small screens instead of pushing the page sideways. Thanks to everyone who wrote in about it.',
    },
  ];

/** Creates Rico's X account with his posts, and returns a session for it. */
async function seedRico(storage: Storage, siteUrl: string): Promise<SessionResponse> {
  const site = { siteUrl, siteName: 'Long Tweet' };
  await storage.kv.set(`users/${RICO.id}`, RICO);
  await storage.kv.set(`handles/x:${RICO.handle}`, { userId: RICO.id });
  const english = SAMPLE_POSTS.find((post) => post.lang === 'en');
  const posts = [
    ...MY_POSTS,
    {
      id: RICO_POST_ID,
      title: english?.title ?? 'longtweet.io: a use case for on-demand static site generation',
      lang: 'en',
      createdAt: '2020-07-15T05:16:50.753Z',
      markdown: english?.markdown ?? 'On-demand static site generation.',
    },
  ];
  for (const post of posts) {
    const record: PostRecord = {
      id: post.id,
      authorId: RICO.id,
      authorHandle: RICO.handle,
      provider: 'x',
      title: post.title,
      lang: post.lang,
      langSource: 'author',
      uiLocale: 'en',
      createdAt: post.createdAt,
      excerpt: excerptFromHtml(renderMarkdown(post.markdown)),
    };
    await publishPost(storage, site, record, { markdown: post.markdown });
  }
  return createSession({ kv: storage.kv, now: Date.now }, RICO);
}

export const DRAFT_EN = {
  title: 'Long Tweet is getting a refresh',
  lang: 'en',
  markdown: `It has been six years since I put Long Tweet online. In that time people have written here in English, Spanish, French, Portuguese and a handful of other languages.

The site still does one thing: you write something long, you get a short link, and you share it. That part is not changing. **It stays free, with no ads, no cookies and no trackers.**

## What is new

- The interface now comes in English, Español, Français and Português.
- You can see a live preview while you write.
- Drafts save as you type, so a closed tab no longer eats your post.
- You can download all of your posts at any time.

## What stays the same

Every post is still a single small page. One request, a few kilobytes, nothing else.

> If a page is only text, it should load like text.

The code is open source under the MIT license, and it is now much easier to run your own copy.`,
};

export const DRAFT_ES = {
  title: 'Long Tweet ahora habla español',
  lang: 'es',
  markdown: `Han pasado seis años desde que puse Long Tweet en línea. Desde entonces aquí se ha escrito en muchos idiomas, no solo en inglés.

Por eso la interfaz ahora también está disponible en español, francés y portugués. **Sigue siendo gratis, sin anuncios, sin cookies y sin rastreadores.**

## Qué hay de nuevo

- Vista previa en vivo mientras escribes.
- Los borradores se guardan solos, así que cerrar la pestaña ya no borra tu texto.
- Puedes descargar todas tus publicaciones cuando quieras.

> Si una página es solo texto, debería cargar como texto.

El código es abierto, con licencia MIT, y ahora es mucho más fácil alojar tu propia copia.`,
};

/** Puts a session (and optionally a draft saved some time ago) into the page's storage. */
export async function signIn(
  page: Page,
  session: SessionResponse,
  draft?: { title: string; markdown: string; lang: string },
  savedMinutesAgo = 120,
): Promise<void> {
  await page.evaluate(
    ({ value, draft, savedAt }) => {
      localStorage.setItem(
        'longtweet.session',
        JSON.stringify({ token: value.token, expiresAt: value.expiresAt, user: value.user }),
      );
      if (draft) localStorage.setItem('longtweet.draft', JSON.stringify({ ...draft, savedAt }));
      else localStorage.removeItem('longtweet.draft');
    },
    {
      value: session,
      draft,
      savedAt: new Date(Date.now() - savedMinutesAgo * 60_000).toISOString(),
    },
  );
}

/** A post shaped like a migrated 2020 post, at the id of a real old link. */
export const LEGACY_POST: PostRecord = {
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
};

export const LEGACY_BODY_HTML = '<p>On-demand static site generation.</p>';

/**
 * Writes all of the above; returns Rico's session. Only e2e/serve.ts calls
 * it, from the server's process, holding the data directory's lock.
 */
export async function seedE2eFixtures(storage: Storage, siteUrl: string): Promise<SessionResponse> {
  await publishPost(storage, { siteUrl, siteName: 'Long Tweet' }, LEGACY_POST, {
    markdown: '',
    bodyHtml: LEGACY_BODY_HTML,
  });
  return seedRico(storage, siteUrl);
}

/** Rico's session, as the e2e server left it in its data directory (read only). */
export function fixtureSession(): SessionResponse {
  const file = path.join(e2eDataDir(), FIXTURE_SESSION_FILE);
  return JSON.parse(readFileSync(file, 'utf8')) as SessionResponse;
}

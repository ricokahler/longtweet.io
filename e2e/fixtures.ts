import type { Storage } from '../src/server/adapters/types';
import { publishPost } from '../src/server/posts/store';
import type { PostRecord } from '../src/shared/types';

// Data the e2e server starts with. It is written by the server's own
// process (e2e/serve.ts) while it holds the data directory's lock: one
// process per data directory, so the tests never write there themselves.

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

export async function seedE2eFixtures(storage: Storage, siteUrl: string): Promise<void> {
  await publishPost(storage, { siteUrl, siteName: 'Long Tweet' }, LEGACY_POST, {
    markdown: '',
    bodyHtml: LEGACY_BODY_HTML,
  });
}

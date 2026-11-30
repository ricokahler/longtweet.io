import type { PostRecord } from '../types';
import { HEALTH_FIXTURE_ID } from '../routing';
import { renderPostPage } from './post-page';

// The uptime-check page served at /healthchk: a real post page from the real
// renderer, with fixed content, so a check that loads it exercises the same
// CloudFront, function and S3 path readers use. It is noindex like every
// post and appears in no list.

export const HEALTH_FIXTURE_MARKER = 'longtweet-health-fixture';

const FIXTURE: PostRecord = {
  id: HEALTH_FIXTURE_ID,
  authorId: 'system',
  authorHandle: 'longtweet',
  provider: 'local',
  title: 'Health check',
  lang: 'en',
  uiLocale: 'en',
  createdAt: '2020-07-15T00:00:00.000Z',
  excerpt: 'This page exists for uptime checks.',
};

export function renderHealthFixture(siteUrl: string, siteName: string): string {
  return renderPostPage({
    post: FIXTURE,
    content: { markdown: `This page exists for uptime checks.\n\n\`${HEALTH_FIXTURE_MARKER}\`` },
    siteUrl,
    siteName,
  });
}

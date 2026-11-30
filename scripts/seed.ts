import path from 'node:path';
import { createFsStorage } from '../src/server/adapters/fs';
import { claimServerPid } from '../src/server/server-pid';
import type { Storage } from '../src/server/adapters/types';
import { hashPassword } from '../src/server/auth/password';
import { newPostId, randomId } from '../src/server/ids';
import { listUserPosts, publishPost } from '../src/server/posts/store';
import { renderMarkdown } from '../src/shared/render/markdown';
import { excerptFromHtml } from '../src/shared/render/text';
import type { HandleRecord, PostRecord, UserRecord } from '../src/shared/types';
import { SAMPLE_POSTS } from './seed-posts';

// npm run seed: a demo account with a few sample posts, for local
// development. Writes to DATA_DIR (default ./data). Safe to run again. It
// holds the data directory's lock while it writes, so it refuses to run
// while a local server uses the same directory (stop the server first).

export const DEMO_HANDLE = 'demo';
export const DEMO_PASSWORD = 'demo-password';

export async function seed(
  storage: Storage,
  site: { siteUrl: string; siteName: string },
  now: () => number = Date.now,
): Promise<{ user: UserRecord; postIds: string[]; created: boolean }> {
  const handleKey = `handles/local:${DEMO_HANDLE}`;
  const existing = await storage.kv.get<HandleRecord>(handleKey);
  let user = existing ? await storage.kv.get<UserRecord>(`users/${existing.userId}`) : null;
  if (user) {
    const posts = await listUserPosts(storage.kv, user.id);
    if (posts.length > 0) return { user, postIds: posts.map((p) => p.id), created: false };
  } else {
    const providerId = randomId(16);
    user = {
      id: `l-${providerId}`,
      provider: 'local',
      providerId,
      handle: DEMO_HANDLE,
      createdAt: new Date(now()).toISOString(),
      passwordHash: await hashPassword(DEMO_PASSWORD),
    };
    await storage.kv.set(`users/${user.id}`, user);
    await storage.kv.set<HandleRecord>(handleKey, { userId: user.id });
  }

  const postIds: string[] = [];
  // Oldest first, one minute apart, so "My posts" shows them in a stable order.
  const start = now() - SAMPLE_POSTS.length * 60_000;
  for (const [index, sample] of SAMPLE_POSTS.entries()) {
    const post: PostRecord = {
      id: newPostId(),
      authorId: user.id,
      authorHandle: user.handle,
      provider: user.provider,
      title: sample.title,
      lang: sample.lang,
      langSource: 'author',
      uiLocale: sample.uiLocale,
      createdAt: new Date(start + index * 60_000).toISOString(),
      excerpt: excerptFromHtml(renderMarkdown(sample.markdown)),
    };
    await publishPost(storage, site, post, { markdown: sample.markdown });
    postIds.push(post.id);
  }
  return { user, postIds, created: true };
}

async function main(): Promise<void> {
  const dataDir = path.resolve(process.env.DATA_DIR ?? 'data');
  const port = process.env.PORT ?? '3000';
  const siteUrl = (process.env.SITE_URL || `http://localhost:${port}`).replace(/\/+$/, '');
  const siteName = process.env.SITE_NAME?.trim() || 'Long Tweet';
  // Port 0: not a server, but the directory is in use all the same.
  const release = await claimServerPid(dataDir, 0);
  let result: Awaited<ReturnType<typeof seed>>;
  try {
    result = await seed(createFsStorage(dataDir), { siteUrl, siteName });
  } finally {
    release();
  }
  console.log(result.created ? 'Seeded demo data.' : 'Demo data already exists.');
  console.log(`Data directory: ${dataDir}`);
  console.log(`Sign in as "${DEMO_HANDLE}" with password "${DEMO_PASSWORD}".`);
  for (const id of result.postIds) console.log(`  ${siteUrl}/${id}`);
}

if (process.argv[1]?.endsWith('seed.ts')) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
}

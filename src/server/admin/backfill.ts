import type { KeyValueStore } from '../adapters/types';
import { mapLimit } from '../posts/store';
import type { PostRecord, UserRecord } from '../../shared/types';
import { changeAccountAnalytics, changePostAnalytics } from './content';

/** Adds records that predate analytics. Each row and its counters commit together. */
export async function backfillContentStats(kv: KeyValueStore): Promise<void> {
  async function walk(prefix: string, visit: (key: string) => Promise<void>) {
    let after: string | null = null;
    do {
      const page = await kv.listPage(prefix, { limit: 100, after });
      await mapLimit(page.keys, 4, visit);
      after = page.next;
    } while (after);
  }
  await walk('users/', async (key) => {
    for (let attempt = 0; attempt < 8; attempt++) {
      const user = await kv.get<UserRecord>(key);
      if (!user) return;
      await changeAccountAnalytics(kv, user, 'backfill', { check: { key, equals: user } });
      // An X sign-in can change the account while backfill reads it. Retry
      // if the source changed, even when the id stayed the same.
      const current = await kv.get<UserRecord>(key);
      if (!current || JSON.stringify(current) === JSON.stringify(user)) return;
    }
    throw new Error('An account changed throughout the analytics backfill. Run it again.');
  });
  await walk('posts/', async (key) => {
    const post = await kv.get<PostRecord | { deleted: true }>(key);
    if (post && !('deleted' in post) && post.state !== 'publishing') {
      await changePostAnalytics(kv, post, 'backfill', { check: { key, equals: post } });
    }
  });
}

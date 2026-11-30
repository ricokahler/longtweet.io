import type { KeyValueStore } from '../adapters/types';
import { snapshotEvent } from '../owner-db/events';

const DAY = 86_400_000;
const PERIODS = { days: 30, weeks: 12, months: 15 };
type Period = keyof typeof PERIODS;
type Activity = { start: string; posts: number; authors: number };
export interface ContentStats {
  posts: number;
  deletions: number;
  accounts: { local: number; x: number };
  languages: { tag: string; posts: number }[];
  activity: Record<Period, Activity[]>;
}

function bucketDate(period: Period, timestamp: number, previous = 0): string {
  const date = new Date(timestamp);
  if (period === 'months')
    return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - previous, 1))
      .toISOString()
      .slice(0, 10);
  const offset = period === 'days' ? previous : ((date.getUTCDay() + 6) % 7) + 7 * previous;
  return new Date(timestamp - offset * DAY).toISOString().slice(0, 10);
}

/** Local development reads its small fixture database on demand. */
export async function readLocalContent(kv: KeyValueStore, now: number): Promise<ContentStats> {
  const periods = ['days', 'weeks', 'months'] as const;
  const groups = {
    days: new Map<string, { posts: number; authors: Set<string> }>(),
    weeks: new Map<string, { posts: number; authors: Set<string> }>(),
    months: new Map<string, { posts: number; authors: Set<string> }>(),
  };
  const languages = new Map<string, number>();
  const accounts = { local: 0, x: 0 };
  let posts = 0;
  let deletions = 0;
  for (const partition of ['users', 'posts'] as const) {
    const prefix = partition + '/';
    for (const key of await kv.list(prefix)) {
      const row = await kv.get<{ deleted?: boolean }>(key);
      if (partition === 'posts' && row?.deleted) deletions++;
      const event = snapshotEvent(partition, key.slice(prefix.length), row);
      if (event?.kind === 'account_created') accounts[event.provider]++;
      if (event?.kind !== 'post_published') continue;
      posts++;
      languages.set(event.language, (languages.get(event.language) ?? 0) + 1);
      for (const period of periods) {
        const bucket = bucketDate(period, Date.parse(event.created_at));
        const group = groups[period].get(bucket) ?? { posts: 0, authors: new Set<string>() };
        group.posts++;
        group.authors.add(event.author_id);
        groups[period].set(bucket, group);
      }
    }
  }
  const activity = (period: Period) =>
    Array.from({ length: PERIODS[period] }, (_, index) => {
      const start = bucketDate(period, now, PERIODS[period] - 1 - index);
      const group = groups[period].get(start);
      return { start, posts: group?.posts ?? 0, authors: group?.authors.size ?? 0 };
    });
  return {
    posts,
    deletions,
    accounts,
    languages: [...languages]
      .map(([tag, posts]) => ({ tag, posts }))
      .sort((a, b) => b.posts - a.posts || a.tag.localeCompare(b.tag)),
    activity: { days: activity('days'), weeks: activity('weeks'), months: activity('months') },
  };
}

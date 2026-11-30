import { setTimeout as delay } from 'node:timers/promises';
import type { KeyValueStore, KvCondition, KvTransactOp } from '../adapters/types';
import { sha256Hex } from '../ids';
import type { PostRecord, UserRecord } from '../../shared/types';

const TOTAL_POSTS = 'analytics-totals/posts';
const TOTAL_DELETIONS = 'analytics-totals/deletions';
const TOTAL_X = 'analytics-totals/x';
const TOTAL_LOCAL = 'analytics-totals/local';
const LANGUAGES = 'analytics-languages/';
const DAY = 86_400_000;
const PERIODS = ['days', 'weeks', 'months'] as const;
type Period = (typeof PERIODS)[number];

type Activity = { posts: number; authors: number };
const EMPTY_ACTIVITY: Activity = { posts: 0, authors: 0 };
class CounterChanged extends Error {}

type Change = 'publish' | 'delete' | 'rollback' | 'backfill';
type Mutation = { write: KvTransactOp; guard?: KvCondition } | { check: KvCondition };
const periodKey = (period: Period, date: string) => `analytics-${period}/${date}`;

function bucketDate(period: Period, timestamp: number, previous = 0): string {
  const date = new Date(timestamp);
  if (period === 'months') {
    return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - previous, 1))
      .toISOString()
      .slice(0, 10);
  }
  const offset = period === 'days' ? previous : ((date.getUTCDay() + 6) % 7) + 7 * previous;
  return new Date(timestamp - offset * DAY).toISOString().slice(0, 10);
}

function comparePut<T>(key: string, current: T | null, value: T): KvTransactOp {
  return {
    put: key,
    value,
    ...(current === null ? { ifAbsent: true } : { ifValue: current }),
  };
}

async function increment(kv: KeyValueStore, key: string, by: number, prune = false) {
  const current = await kv.get<number>(key);
  const next = (current ?? 0) + by;
  if (next < 0) throw new CounterChanged();
  const write: KvTransactOp =
    prune && next === 0 && current !== null
      ? { delete: key, ifValue: current }
      : comparePut(key, current, next);
  return { current, next, write };
}

async function changePeriod(
  kv: KeyValueStore,
  period: Period,
  date: string,
  authorId: string,
  by: number,
): Promise<KvTransactOp[]> {
  const key = periodKey(period, date);
  const author = sha256Hex(`${key}\n${authorId}`);
  const [current, count] = await Promise.all([
    kv.get<Activity>(key),
    increment(kv, `analytics-author-counts/${author}`, by, true),
  ]);
  const { posts, authors } = current ?? EMPTY_ACTIVITY;
  return [
    count.write,
    comparePut(key, current, {
      posts: posts + by,
      authors: authors + Number(count.next > 0) - Number((count.current ?? 0) > 0),
    }),
  ];
}

interface StatsPlan {
  ops: KvTransactOp[];
  checks: KvCondition[];
}

async function retryUpdate(
  kv: KeyValueStore,
  source: Mutation,
  plan: () => Promise<StatsPlan | null>,
): Promise<boolean> {
  for (let attempt = 0; attempt < 16; attempt++) {
    const update = await plan().catch((error: unknown) => {
      // A concurrent delete can remove the marker and its counts between
      // the reads. Retry against the new state before preparing any writes.
      if (error instanceof CounterChanged) return undefined;
      throw error;
    });
    if (update === undefined) continue;
    if (!update) return false;
    const guard = 'write' in source ? source.guard : source.check;
    const result = await kv.transact(
      'write' in source ? [source.write, ...update.ops] : update.ops,
      guard ? [guard, ...update.checks] : update.checks,
    );
    if (result.ok) return true;
    if (result.index === 0 && (result.reason === 'op' ? 'write' in source : guard !== undefined)) {
      return false;
    }
    // Writers that touched the same count race on its previous value. Each
    // retry reads all counts again. Stagger retries under a burst of writes.
    await delay(Math.random() * Math.min(10 * 2 ** attempt, 100));
  }
  throw new Error('Too much contention on analytics counters');
}

interface Membership {
  adding: boolean;
  counted: boolean;
  ops: KvTransactOp[];
  checks: KvCondition[];
}

async function membership(
  kv: KeyValueStore,
  marker: string,
  change: Change,
): Promise<Membership | null> {
  const adding = change === 'publish' || change === 'backfill';
  const counted = (await kv.get<boolean>(marker)) === true;
  if (adding && counted) return null;
  return {
    adding,
    counted,
    ops: adding
      ? [{ put: marker, value: true, ifAbsent: true }]
      : counted
        ? [{ delete: marker, ifValue: true }]
        : [],
    checks: adding || counted ? [] : [{ key: marker, ifAbsent: true }],
  };
}

/** Changes a live post and its aggregate membership at the same commit point. */
export function changePostAnalytics(
  kv: KeyValueStore,
  post: PostRecord,
  change: Change,
  source: Mutation,
): Promise<boolean> {
  const marker = `analytics-posts/${sha256Hex(post.id)}`;
  return retryUpdate(kv, source, async () => {
    const entry = await membership(kv, marker, change);
    if (!entry) return null;
    const { adding, counted, ops, checks } = entry;
    if (adding || counted) {
      const by = adding ? 1 : -1;
      const timestamp = Date.parse(post.createdAt);
      const [posts, language, ...activity] = await Promise.all([
        increment(kv, TOTAL_POSTS, by),
        increment(kv, LANGUAGES + post.lang, by, true),
        ...PERIODS.map((period) =>
          changePeriod(kv, period, bucketDate(period, timestamp), post.authorId, by),
        ),
      ]);
      ops.push(posts.write, language.write, ...activity.flat());
    }
    if (change === 'delete') ops.push((await increment(kv, TOTAL_DELETIONS, 1)).write);
    return { ops, checks };
  });
}

export function changeAccountAnalytics(
  kv: KeyValueStore,
  user: UserRecord,
  change: Change,
  source: Mutation,
): Promise<boolean> {
  const marker = `analytics-accounts/${sha256Hex(`${user.id}\n${user.createdAt}`)}`;
  return retryUpdate(kv, source, async () => {
    const entry = await membership(kv, marker, change);
    if (!entry) return null;
    if (entry.adding || entry.counted) {
      const key = user.provider === 'x' ? TOTAL_X : TOTAL_LOCAL;
      entry.ops.push((await increment(kv, key, entry.adding ? 1 : -1)).write);
    }
    return entry;
  });
}

async function readPeriod(kv: KeyValueStore, period: Period, now: number, length: number) {
  return Promise.all(
    Array.from({ length }, async (_, index) => {
      const start = bucketDate(period, now, length - index - 1);
      const activity = await kv.get<Activity>(periodKey(period, start));
      return { start, ...(activity ?? EMPTY_ACTIVITY) };
    }),
  );
}

async function readLanguages(kv: KeyValueStore) {
  const result: { tag: string; posts: number }[] = [];
  let after: string | null = null;
  do {
    const page = await kv.listPage(LANGUAGES, { limit: 50, after });
    result.push(
      ...(await Promise.all(
        page.keys.map(async (key) => ({
          tag: key.slice(LANGUAGES.length),
          posts: (await kv.get<number>(key)) ?? 0,
        })),
      )),
    );
    after = page.next;
  } while (after);
  return result
    .filter(({ posts }) => posts > 0)
    .sort((a, b) => b.posts - a.posts || a.tag.localeCompare(b.tag));
}

export async function readContentStats(kv: KeyValueStore, now: number) {
  const [posts, deletions, x, local, languages, days, weeks, months] = await Promise.all([
    kv.get<number>(TOTAL_POSTS),
    kv.get<number>(TOTAL_DELETIONS),
    kv.get<number>(TOTAL_X),
    kv.get<number>(TOTAL_LOCAL),
    readLanguages(kv),
    readPeriod(kv, 'days', now, 30),
    readPeriod(kv, 'weeks', now, 12),
    readPeriod(kv, 'months', now, 15),
  ]);
  return {
    posts: posts ?? 0,
    deletions: deletions ?? 0,
    accounts: { x: x ?? 0, local: local ?? 0 },
    languages,
    activity: { days, weeks, months },
  };
}

export type ContentStats = Awaited<ReturnType<typeof readContentStats>>;

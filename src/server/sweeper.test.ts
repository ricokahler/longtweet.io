import { describe, expect, it, vi } from 'vitest';
import { requestDeletion } from './accounts';
import { createMemoryStorage } from './adapters/memory';
import type { CdnInvalidator } from './cdn';
import { createJsonLogger } from './logger';
import { publishPost } from './posts/store';
import { runDeletionSweep, SweepFailedError } from './sweeper';
import type { PostRecord, UserRecord } from '../shared/types';

const NOW = Date.parse('2026-11-29T12:00:00Z');

function setup() {
  const storage = createMemoryStorage(() => NOW);
  const cdn: CdnInvalidator = { invalidatePosts: () => Promise.resolve() };
  const lines: Record<string, unknown>[] = [];
  const logger = createJsonLogger(
    { stage: 'staging' },
    (line) => lines.push(JSON.parse(line) as Record<string, unknown>),
    () => new Date(NOW),
  );
  async function accountToDelete(id: string, posts: number, startedAt = NOW) {
    const user: UserRecord = {
      id,
      provider: 'local',
      providerId: id,
      handle: id.replace('-', '_'),
      createdAt: new Date(NOW - 86_400_000).toISOString(),
    };
    await storage.kv.set(`users/${id}`, user);
    for (let i = 0; i < posts; i++) {
      const post: PostRecord = {
        id: `${id.slice(-3)}post${i}00`.slice(0, 9),
        authorId: id,
        authorHandle: user.handle,
        provider: 'local',
        title: 'T',
        lang: 'en',
        uiLocale: 'en',
        createdAt: user.createdAt,
        excerpt: '',
      };
      await publishPost(storage, { siteUrl: 'https://x.example', siteName: 'Long Tweet' }, post, {
        markdown: 'Body',
      });
    }
    await requestDeletion(storage.kv, user, () => startedAt);
    return user;
  }
  return { storage, cdn, lines, logger, accountToDelete };
}

describe('runDeletionSweep', () => {
  it('withdraws a publish that died midway, once it is old enough', async () => {
    const { storage, cdn, lines, logger } = setup();
    let now = NOW;
    const post: PostRecord = {
      id: 'stale0000',
      authorId: 'l-writer',
      authorHandle: 'writer',
      provider: 'local',
      title: 'T',
      lang: 'en',
      uiLocale: 'en',
      createdAt: new Date(NOW).toISOString(),
      excerpt: '',
    };
    await storage.kv.set('users/l-writer', {
      id: 'l-writer',
      provider: 'local',
      providerId: 'writer',
      handle: 'writer',
      createdAt: new Date(NOW - 86_400_000).toISOString(),
      publishing: { stale0000: new Date(NOW).toISOString() },
    } satisfies UserRecord);
    // The publisher writes its page and dies before going live.
    const put = storage.blobs.put.bind(storage.blobs);
    const putSpy = vi.spyOn(storage.blobs, 'put').mockImplementation(async (key, body, options) => {
      await put(key, body, options);
      if (key === 'posts/stale0000') await new Promise(() => undefined);
    });
    void publishPost(
      storage,
      { siteUrl: 'https://x.example', siteName: 'Long Tweet' },
      post,
      { markdown: 'Body' },
      { now: () => now },
    );
    await vi.waitFor(() => expect(storage.blobs.keys()).toHaveLength(2));
    putSpy.mockRestore();
    expect(await storage.kv.get<PostRecord>('posts/stale0000')).toMatchObject({
      state: 'publishing',
    });

    // Not yet: it may still be at work.
    now += 4 * 60_000;
    let result = await runDeletionSweep({ ...storage, cdn }, logger, 'staging', () => now);
    expect(result.stalePublishes).toMatchObject({ withdrawn: 0, failed: 0 });
    expect(storage.blobs.keys()).toHaveLength(2);

    now += 2 * 60_000;
    result = await runDeletionSweep({ ...storage, cdn }, logger, 'staging', () => now);
    expect(result.stalePublishes).toMatchObject({ withdrawn: 1, failed: 0 });
    expect(storage.blobs.keys()).toEqual([]);
    expect(await storage.kv.get('posts/stale0000')).toEqual({ deleted: true });
    expect(await storage.kv.list('user-posts/l-writer/')).toEqual([]);
    expect(await storage.kv.list('publishing/')).toEqual([]);
    expect((await storage.kv.get<UserRecord>('users/l-writer'))?.publishing).toEqual({});
    expect(lines.at(-1)).toMatchObject({ level: 'info', stalePublishesWithdrawn: 1 });
  });

  it('leaves a live post alone and only clears its leftover marker', async () => {
    const { storage, cdn, logger } = setup();
    const post: PostRecord = {
      id: 'live00000',
      authorId: 'l-writer',
      authorHandle: 'writer',
      provider: 'local',
      title: 'T',
      lang: 'en',
      uiLocale: 'en',
      createdAt: new Date(NOW).toISOString(),
      excerpt: '',
    };
    await publishPost(
      storage,
      { siteUrl: 'https://x.example', siteName: 'Long Tweet' },
      post,
      {
        markdown: 'Body',
      },
      { now: () => NOW },
    );
    // As if removing the marker had failed when the post went live.
    await storage.kv.set('publishing/live00000', {
      authorId: 'l-writer',
      startedAt: new Date(NOW).toISOString(),
    });
    const later = NOW + 10 * 60_000;
    const result = await runDeletionSweep({ ...storage, cdn }, logger, 'staging', () => later);
    expect(result.stalePublishes).toMatchObject({ withdrawn: 0, cleared: 1 });
    expect(storage.blobs.keys().sort()).toEqual(['content/live00000.json', 'posts/live00000']);
    expect(await storage.kv.get<PostRecord>('posts/live00000')).toMatchObject({ state: 'live' });
    expect(await storage.kv.list('publishing/')).toEqual([]);
  });

  it('finishes open deletions and reports the run in one log line with metrics', async () => {
    const { storage, cdn, lines, logger, accountToDelete } = setup();
    await accountToDelete('l-aaa', 2);
    const result = await runDeletionSweep({ ...storage, cdn }, logger, 'staging', () => NOW);
    expect(result).toMatchObject({ finished: 1, pending: 0, failed: 0, deferred: 0 });
    expect(storage.blobs.keys()).toEqual([]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      level: 'info',
      msg: 'sweep',
      stage: 'staging',
      finished: 1,
      pending: 0,
      failed: 0,
      deferred: 0,
      oldestOpenSeconds: 0,
      stalePublishesWithdrawn: 0,
      stalePublishesFailed: 0,
      // CloudWatch embedded metric format: these become metrics without an API call.
      DeletionJobsFailed: 0,
      DeletionJobsOpen: 0,
      DeletionOldestOpenSeconds: 0,
      StalePublishCleanupsFailed: 0,
      _aws: {
        Timestamp: NOW,
        CloudWatchMetrics: [
          {
            Namespace: 'LongTweet/staging',
            Dimensions: [[]],
            Metrics: [
              { Name: 'DeletionJobsFailed', Unit: 'Count' },
              { Name: 'DeletionJobsOpen', Unit: 'Count' },
              { Name: 'DeletionOldestOpenSeconds', Unit: 'Seconds' },
              { Name: 'StalePublishCleanupsFailed', Unit: 'Count' },
            ],
          },
        ],
      },
    });
    expect(lines[0]).not.toHaveProperty('failures');
    // No user ids, handles or post ids in the line.
    expect(JSON.stringify(lines[0])).not.toMatch(/l-aaa|l_aaa|aaapost/);
  });

  it('fails the invocation when any job failed, after working on the others', async () => {
    const { storage, cdn, lines, logger, accountToDelete } = setup();
    await accountToDelete('l-bad', 1, NOW - 3_600_000);
    await accountToDelete('l-good', 1);
    const remove = storage.blobs.delete.bind(storage.blobs);
    vi.spyOn(storage.blobs, 'delete').mockImplementation(async (key) => {
      if (key.includes('badpost')) throw new RangeError('no');
      await remove(key);
    });
    await expect(
      runDeletionSweep({ ...storage, cdn }, logger, 'staging', () => NOW),
    ).rejects.toThrow(SweepFailedError);
    // The healthy job was finished all the same.
    expect(await storage.kv.get('users/l-good')).toBeNull();
    expect(await storage.kv.get('users/l-bad')).not.toBeNull();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      level: 'error',
      msg: 'sweep',
      finished: 1,
      failed: 1,
      failures: 'RangeError',
      oldestOpenSeconds: 3600,
      DeletionJobsFailed: 1,
      DeletionJobsOpen: 1,
      DeletionOldestOpenSeconds: 3600,
    });
  });

  it('logs and fails when the sweep cannot run at all', async () => {
    const { storage, cdn, lines, logger } = setup();
    vi.spyOn(storage.kv, 'listPage').mockRejectedValue(new TypeError('table unreachable'));
    await expect(
      runDeletionSweep({ ...storage, cdn }, logger, 'staging', () => NOW),
    ).rejects.toThrow('table unreachable');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: 'error', msg: 'sweep', errorName: 'TypeError' });
  });

  it('is quiet and cheap when there is nothing to do', async () => {
    const { storage, cdn, lines, logger } = setup();
    const get = vi.spyOn(storage.kv, 'get');
    const listPage = vi.spyOn(storage.kv, 'listPage');
    const result = await runDeletionSweep({ ...storage, cdn }, logger, 'staging', () => NOW);
    expect(result).toMatchObject({ finished: 0, pending: 0, failed: 0, deferred: 0 });
    // One page of deletion jobs and one of publish markers, each with its cursor.
    expect(listPage.mock.calls.map(([prefix]) => prefix)).toEqual(['deletions/', 'publishing/']);
    expect(get).toHaveBeenCalledTimes(2);
    expect(lines[0]).toMatchObject({ level: 'info', DeletionJobsOpen: 0 });
  });
});

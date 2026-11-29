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
      // CloudWatch embedded metric format: these become metrics without an API call.
      DeletionJobsFailed: 0,
      DeletionJobsOpen: 0,
      DeletionOldestOpenSeconds: 0,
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
    expect(listPage).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledTimes(1);
    expect(lines[0]).toMatchObject({ level: 'info', DeletionJobsOpen: 0 });
  });
});

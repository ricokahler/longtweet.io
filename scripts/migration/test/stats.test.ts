import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { scanSnapshot } from '../legacy/scan';
import { LocalSnapshot } from '../snapshot/store';
import { computeStats, formatStats, NOT_INCLUDED_NOTE } from '../stats/stats';
import { legacyBucketSnapshot } from './helpers';

describe('usage stats from a snapshot (synthetic fixtures only)', () => {
  it('counts posts, authors, months, years, languages and median length', async () => {
    const stats = computeStats(await scanSnapshot(new LocalSnapshot(await legacyBucketSnapshot())));
    assert.equal(stats.totalPosts, 16);
    assert.equal(stats.distinctAuthors, 13);
    assert.equal(stats.firstPostAt, '2020-07-15T05:16:50.753Z');
    assert.equal(stats.lastPostAt, '2025-05-05T05:05:05.000Z');
    assert.deepEqual(stats.byYear, [
      { year: '2020', posts: 10, activePosters: 8 },
      { year: '2021', posts: 2, activePosters: 2 },
      { year: '2022', posts: 1, activePosters: 1 },
      { year: '2023', posts: 1, activePosters: 1 },
      { year: '2024', posts: 1, activePosters: 1 },
      { year: '2025', posts: 1, activePosters: 1 },
    ]);
    assert.deepEqual(stats.byMonth.slice(0, 2), [
      { month: '2020-07', posts: 4, activePosters: 3 },
      { month: '2020-08', posts: 2, activePosters: 1 },
    ]);
    assert.equal(
      stats.byMonth.reduce((s, m) => s + m.posts, 0),
      16,
    );
    assert.deepEqual(
      stats.languages.map((l) => [l.lang, l.posts]),
      [
        ['en', 9],
        ['ar', 1],
        ['de', 1],
        ['es', 1],
        ['fr', 1],
        ['ja', 1],
        ['pt', 1],
        ['und', 1],
      ],
    );
    assert.ok((stats.medianLength.characters ?? 0) > 0);
    assert.deepEqual(stats.otherObjects, {
      'folder-marker': 1,
      'nested-key': 1,
      'spa-index': 1,
      'site-file': 7,
    });

    const text = formatStats(stats);
    assert.match(text, /Total posts {7}16/);
    assert.match(text, /Distinct authors {2}13/);
    assert.match(text, /Posts and active posters per month/);
    assert.ok(text.includes(NOT_INCLUDED_NOTE), 'says that traffic is out of scope');
  });
});

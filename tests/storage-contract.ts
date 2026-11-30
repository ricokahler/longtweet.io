import { describe, expect, it } from 'vitest';
import type { BlobStore, KeyValueStore } from '../src/server/adapters/types';

// One behavioral contract for every storage adapter. Each adapter's test
// file calls these with a factory that returns a fresh, empty store.

export interface Clock {
  now: () => number;
  advance: (ms: number) => void;
}

export function createClock(start = Date.parse('2026-01-01T00:00:00Z')): Clock {
  let current = start;
  return { now: () => current, advance: (ms) => (current += ms) };
}

export function kvContract(
  name: string,
  create: (clock: Clock) => KeyValueStore | Promise<KeyValueStore>,
): void {
  describe(`KeyValueStore contract: ${name}`, () => {
    const setup = async () => {
      const clock = createClock();
      return { clock, kv: await create(clock) };
    };

    it('returns null for a missing key', async () => {
      const { kv } = await setup();
      expect(await kv.get('users/nobody')).toBeNull();
    });

    it('stores and returns JSON values', async () => {
      const { kv } = await setup();
      const value = { id: 'u1', nested: { list: [1, 2, 3], ok: true }, text: 'héllo 👋 "quotes"' };
      await kv.set('users/u1', value);
      expect(await kv.get('users/u1')).toEqual(value);
    });

    it('overwrites on set', async () => {
      const { kv } = await setup();
      await kv.set('users/u1', { v: 1 });
      await kv.set('users/u1', { v: 2 });
      expect(await kv.get('users/u1')).toEqual({ v: 2 });
    });

    it('deletes, and deleting a missing key is fine', async () => {
      const { kv } = await setup();
      await kv.set('users/u1', { v: 1 });
      await kv.delete('users/u1');
      expect(await kv.get('users/u1')).toBeNull();
      await expect(kv.delete('users/u1')).resolves.toBeUndefined();
    });

    it('setIfAbsent writes once and refuses a taken key', async () => {
      const { kv } = await setup();
      expect(await kv.setIfAbsent('handles/local:rico', { userId: 'a' })).toBe(true);
      expect(await kv.setIfAbsent('handles/local:rico', { userId: 'b' })).toBe(false);
      expect(await kv.get('handles/local:rico')).toEqual({ userId: 'a' });
    });

    it('compare-and-set writes only at the expected version', async () => {
      const { kv } = await setup();
      expect(await kv.getVersioned('users/u1')).toBeNull();
      await kv.set('users/u1', { n: 1 });
      const first = await kv.getVersioned<{ n: number }>('users/u1');
      expect(first?.value).toEqual({ n: 1 });
      expect(first?.version).toBeTruthy();
      expect(await kv.setIfVersion('users/u1', { n: 2 }, first?.version ?? '')).toBe(true);
      // The old version no longer matches: a second writer that read v1 loses.
      expect(await kv.setIfVersion('users/u1', { n: 3 }, first?.version ?? '')).toBe(false);
      const second = await kv.getVersioned<{ n: number }>('users/u1');
      expect(second?.value).toEqual({ n: 2 });
      expect(second?.version).not.toBe(first?.version);
      expect(await kv.setIfVersion('users/missing', { n: 1 }, second?.version ?? '')).toBe(false);
      expect(await kv.get('users/missing')).toBeNull();
    });

    it('compare-and-set fails once the value expired or was deleted', async () => {
      const { kv, clock } = await setup();
      await kv.set('x-login/a', { n: 1 }, { expiresAt: clock.now() + 1000 });
      const v = await kv.getVersioned('x-login/a');
      clock.advance(1000);
      expect(await kv.setIfVersion('x-login/a', { n: 2 }, v?.version ?? '')).toBe(false);
      await kv.set('users/u2', { n: 1 });
      const u = await kv.getVersioned('users/u2');
      await kv.delete('users/u2');
      expect(await kv.setIfVersion('users/u2', { n: 2 }, u?.version ?? '')).toBe(false);
    });

    it('only one racing compare-and-set wins', async () => {
      const { kv } = await setup();
      await kv.set('users/u1', { n: 0 });
      const v = await kv.getVersioned('users/u1');
      const results = await Promise.all(
        [1, 2, 3, 4, 5].map((n) => kv.setIfVersion('users/u1', { n }, v?.version ?? '')),
      );
      expect(results.filter(Boolean)).toHaveLength(1);
    });

    it('compare-and-set by value, ignoring key order', async () => {
      const { kv } = await setup();
      await kv.set('posts/abc123xyz', {
        b: 2,
        a: 1,
        nested: { y: 1, x: [1, 2] },
        '10': 'x',
        '2': 'y',
      });
      const current = await kv.get<Record<string, unknown>>('posts/abc123xyz');
      const reordered: Record<string, unknown> = {
        nested: { x: [1, 2], y: 1 },
        a: 1,
        b: 2,
        '2': 'y',
        '10': 'x',
      };
      expect(
        await kv.setIfValue<Record<string, unknown>>('posts/abc123xyz', reordered, { a: 3 }),
      ).toBe(true);
      expect(await kv.get('posts/abc123xyz')).toEqual({ a: 3 });
      // The old value no longer matches.
      expect(await kv.setIfValue('posts/abc123xyz', current, { a: 4 })).toBe(false);
      expect(await kv.setIfValue('posts/missing00', { a: 3 }, { a: 5 })).toBe(false);
      expect(await kv.get('posts/missing00')).toBeNull();
    });

    it('conditional delete by value', async () => {
      const { kv, clock } = await setup();
      await kv.set('posts/abc123xyz', { a: 1 });
      expect(await kv.deleteIfValue('posts/abc123xyz', { a: 2 })).toBe(false);
      expect(await kv.get('posts/abc123xyz')).toEqual({ a: 1 });
      expect(await kv.deleteIfValue('posts/abc123xyz', { a: 1 })).toBe(true);
      expect(await kv.get('posts/abc123xyz')).toBeNull();
      expect(await kv.deleteIfValue('posts/abc123xyz', { a: 1 })).toBe(false);
      await kv.set('sessions/old', { a: 1 }, { expiresAt: clock.now() + 5 });
      clock.advance(5);
      expect(await kv.deleteIfValue('sessions/old', { a: 1 })).toBe(false);
    });

    it('only one racing compare-and-set by value wins', async () => {
      const { kv } = await setup();
      await kv.set('posts/abc123xyz', { n: 0 });
      const results = await Promise.all(
        [1, 2, 3, 4].map((n) => kv.setIfValue('posts/abc123xyz', { n: 0 }, { n })),
      );
      expect(results.filter(Boolean)).toHaveLength(1);
    });

    it('never resurrects a value that a racing take or delete removed', async () => {
      const { kv } = await setup();
      for (let round = 0; round < 25; round++) {
        const key = `users/race${round}`;
        await kv.set(key, { n: 0 });
        const v = await kv.getVersioned<{ n: number }>(key);
        const [taken, swapped] = await Promise.all([
          kv.take<{ n: number }>(key),
          kv.setIfVersion(key, { n: 1 }, v?.version ?? ''),
        ]);
        // Either the take won (and the swap failed), or the swap won and the
        // take removed the new value. Never: both "won" and the key is back.
        if (swapped) expect(taken).toEqual({ n: 1 });
        else expect(taken).toEqual({ n: 0 });
        expect(await kv.get(key)).toBeNull();

        await kv.set(key, { n: 0 });
        await Promise.all([kv.delete(key), kv.setIfValue(key, { n: 0 }, { n: 2 })]);
        // A swap that committed first was then deleted; one that came after
        // the delete failed. Either way the key is gone.
        expect(await kv.get(key)).toBeNull();
      }
    });

    it('take returns the value to exactly one of several racing callers', async () => {
      const { kv } = await setup();
      await kv.set('x-login/state', { secret: 's' });
      const results = await Promise.all([1, 2, 3, 4].map(() => kv.take('x-login/state')));
      expect(results.filter((r) => r !== null)).toEqual([{ secret: 's' }]);
      expect(await kv.get('x-login/state')).toBeNull();
      expect(await kv.take('x-login/state')).toBeNull();
    });

    it('take treats an expired value as missing and removes it', async () => {
      const { kv, clock } = await setup();
      await kv.set('x-login/old', { secret: 's' }, { expiresAt: clock.now() + 10 });
      clock.advance(10);
      expect(await kv.take('x-login/old')).toBeNull();
      expect(await kv.list('x-login/')).toEqual([]);
    });

    it('only one racing setIfAbsent wins', async () => {
      const { kv } = await setup();
      const results = await Promise.all(
        ['a', 'b', 'c', 'd'].map((id) => kv.setIfAbsent('handles/local:same', { userId: id })),
      );
      expect(results.filter(Boolean)).toHaveLength(1);
    });

    it('treats expired items as missing, including for setIfAbsent and list', async () => {
      const { kv, clock } = await setup();
      await kv.set('sessions/abc', { userId: 'u1' }, { expiresAt: clock.now() + 1000 });
      expect(await kv.get('sessions/abc')).toEqual({ userId: 'u1' });
      expect(await kv.list('sessions/')).toEqual(['sessions/abc']);
      clock.advance(1000);
      expect(await kv.get('sessions/abc')).toBeNull();
      expect(await kv.list('sessions/')).toEqual([]);
      expect(await kv.setIfAbsent('sessions/abc', { userId: 'u2' })).toBe(true);
      expect(await kv.get('sessions/abc')).toEqual({ userId: 'u2' });
    });

    it('lists direct children of a prefix, sorted, without deeper keys or look-alikes', async () => {
      const { kv } = await setup();
      await kv.set('user-posts/u1/bbb', { createdAt: '2' });
      await kv.set('user-posts/u1/aaa', { createdAt: '1' });
      await kv.set('user-posts/u1/Ccc', { createdAt: '3' });
      await kv.set('user-posts/u1x/zzz', { createdAt: '4' });
      await kv.set('user-posts/u1/aaa/deeper', { createdAt: '5' });
      await kv.set('user-posts/u2/aaa', { createdAt: '6' });
      expect(await kv.list('user-posts/u1/')).toEqual([
        'user-posts/u1/Ccc',
        'user-posts/u1/aaa',
        'user-posts/u1/bbb',
      ]);
      expect(await kv.list('user-posts/u3/')).toEqual([]);
    });

    it('pages through a listing in key order, a bounded number of keys at a time', async () => {
      const { kv, clock } = await setup();
      const ids = ['Zed', '_x', 'a-1', 'a1', 'b', 'c', 'd'];
      for (const id of ['c', 'a1', 'Zed', 'd', '_x', 'b', 'a-1']) {
        await kv.set(`user-posts/u1/${id}`, { id });
      }
      await kv.set('user-posts/u2/other', {});
      await kv.set('user-posts/u1/deeper/x', {});
      await kv.set('user-posts/u1/gone', {}, { expiresAt: clock.now() + 10 });
      clock.advance(11);

      const seen: string[] = [];
      let after: string | null = null;
      let pages = 0;
      do {
        const page = await kv.listPage('user-posts/u1/', { limit: 3, after });
        expect(page.keys.length).toBeLessThanOrEqual(3);
        seen.push(...page.keys);
        after = page.next;
        pages += 1;
      } while (after !== null);
      // UTF-8 byte order, on every store.
      expect(seen).toEqual(ids.map((id) => `user-posts/u1/${id}`));
      expect(pages).toBe(3);

      // A full last page says so: no empty page follows.
      const exact = await kv.listPage('user-posts/u1/', { limit: 7 });
      expect(exact).toEqual({ keys: seen, next: null });
      expect(await kv.listPage('user-posts/nobody/', { limit: 5 })).toEqual({
        keys: [],
        next: null,
      });
    });

    it('a page cursor is a position: it works after that key was deleted, and sees new keys', async () => {
      const { kv } = await setup();
      for (const id of ['a', 'b', 'c', 'd', 'e']) await kv.set(`user-posts/u1/${id}`, {});
      const first = await kv.listPage('user-posts/u1/', { limit: 2 });
      expect(first).toEqual({
        keys: ['user-posts/u1/a', 'user-posts/u1/b'],
        next: 'user-posts/u1/b',
      });
      // Between pages: the cursor key and a later key go, a new key arrives.
      await kv.delete('user-posts/u1/b');
      await kv.delete('user-posts/u1/d');
      await kv.set('user-posts/u1/cc', {});
      const second = await kv.listPage('user-posts/u1/', { limit: 2, after: first.next });
      expect(second).toEqual({
        keys: ['user-posts/u1/c', 'user-posts/u1/cc'],
        next: 'user-posts/u1/cc',
      });
      const third = await kv.listPage('user-posts/u1/', { limit: 2, after: second.next });
      expect(third).toEqual({ keys: ['user-posts/u1/e'], next: null });
    });

    it('rejects bad page arguments', async () => {
      const { kv } = await setup();
      await expect(kv.listPage('user-posts/u1/', { limit: 0 })).rejects.toThrow();
      await expect(kv.listPage('user-posts/u1/', { limit: 1001 })).rejects.toThrow();
      await expect(kv.listPage('user-posts/u1/', { limit: 1.5 })).rejects.toThrow();
      await expect(kv.listPage('user-posts/u1', { limit: 5 })).rejects.toThrow();
      await expect(
        kv.listPage('user-posts/u1/', { limit: 5, after: 'user-posts/u2/x' }),
      ).rejects.toThrow();
    });

    it('transact: applies every op together', async () => {
      const { kv, clock } = await setup();
      await kv.set('users/u1', { n: 1, tags: ['a'] });
      await kv.set('index/old', { userId: 'u1' });
      expect(
        await kv.transact([
          // Expected values compare as canonical JSON: key order does not matter.
          { put: 'users/u1', ifValue: { tags: ['a'], n: 1 }, value: { n: 2, tags: ['a'] } },
          { put: 'handles/new', ifAbsent: true, value: { userId: 'u1' } },
          { put: 'sessions/s1', value: { userId: 'u1' }, expiresAt: clock.now() + 1000 },
          { delete: 'index/old', ifValue: { userId: 'u1' } },
        ]),
      ).toEqual({ ok: true });
      expect(await kv.get('users/u1')).toEqual({ n: 2, tags: ['a'] });
      expect(await kv.get('handles/new')).toEqual({ userId: 'u1' });
      expect(await kv.get('index/old')).toBeNull();
      expect(await kv.get('sessions/s1')).toEqual({ userId: 'u1' });
      clock.advance(1001);
      expect(await kv.get('sessions/s1')).toBeNull();
      // A plain put also replaces, and a new version comes with it.
      const before = await kv.getVersioned('users/u1');
      expect(await kv.transact([{ put: 'users/u1', value: { n: 3 } }])).toEqual({ ok: true });
      expect((await kv.getVersioned('users/u1'))?.version).not.toBe(before?.version);
    });

    it('transact: writes nothing when any op or condition fails, and says which', async () => {
      const { kv, clock } = await setup();
      await kv.set('users/u1', { n: 1 });
      await kv.set('handles/taken', { userId: 'other' });
      await kv.set('locks/run', { token: 't1' });
      await kv.set('locks/old', { token: 't0' }, { expiresAt: clock.now() + 10 });
      clock.advance(11);
      const snapshot = async () =>
        Promise.all(
          ['users/u1', 'handles/taken', 'handles/free', 'locks/run', 'data/x'].map((key) =>
            kv.get(key),
          ),
        );
      const before = await snapshot();
      const fails: Array<[Parameters<KeyValueStore['transact']>, unknown]> = [
        // A taken key for ifAbsent.
        [
          [
            [
              { put: 'handles/free', ifAbsent: true, value: { userId: 'u1' } },
              { put: 'handles/taken', ifAbsent: true, value: { userId: 'u1' } },
            ],
          ],
          { ok: false, reason: 'op', index: 1 },
        ],
        // A value that is not the expected one.
        [
          [[{ put: 'users/u1', ifValue: { n: 2 }, value: { n: 3 } }]],
          { ok: false, reason: 'op', index: 0 },
        ],
        // A delete of a missing key.
        [
          [
            [
              { put: 'data/x', value: { a: 1 } },
              { delete: 'handles/free', ifValue: { userId: 'u1' } },
            ],
          ],
          { ok: false, reason: 'op', index: 1 },
        ],
        // A condition on another token, on a missing key, on an expired key.
        [
          [[{ put: 'data/x', value: { a: 1 } }], [{ key: 'locks/run', equals: { token: 't2' } }]],
          { ok: false, reason: 'condition', index: 0 },
        ],
        [
          [
            [{ put: 'data/x', value: { a: 1 } }],
            [
              { key: 'locks/run', equals: { token: 't1' } },
              { key: 'locks/none', equals: { token: 't1' } },
            ],
          ],
          { ok: false, reason: 'condition', index: 1 },
        ],
        [
          [[{ put: 'data/x', value: { a: 1 } }], [{ key: 'locks/old', equals: { token: 't0' } }]],
          { ok: false, reason: 'condition', index: 0 },
        ],
        // Several failing: ops are reported before conditions, the first one first.
        [
          [
            [
              { put: 'data/x', value: { a: 1 } },
              { put: 'handles/taken', ifAbsent: true, value: {} },
              { put: 'users/u1', ifValue: { n: 9 }, value: {} },
            ],
            [{ key: 'locks/run', equals: { token: 'nope' } }],
          ],
          { ok: false, reason: 'op', index: 1 },
        ],
      ];
      for (const [args, expected] of fails) {
        expect(await kv.transact(...args), JSON.stringify(args)).toEqual(expected);
        expect(await snapshot()).toEqual(before);
      }
      // The same op with a holding condition goes through.
      expect(
        await kv.transact(
          [{ put: 'data/x', value: { a: 1 } }],
          [{ key: 'locks/run', equals: { token: 't1' } }],
        ),
      ).toEqual({ ok: true });
      expect(await kv.get('data/x')).toEqual({ a: 1 });
      // An expired key counts as absent for ifAbsent.
      expect(
        await kv.transact([{ put: 'locks/old', ifAbsent: true, value: { token: 't3' } }]),
      ).toEqual({ ok: true });
    });

    it('transact: a value that cannot be stored fails the whole transaction, untouched', async () => {
      const { kv } = await setup();
      await kv.set('users/u1', { n: 1 });
      const unstorable = {
        toJSON: () => {
          throw new Error('cannot serialize');
        },
      };
      await expect(
        kv.transact([
          { put: 'users/u1', ifValue: { n: 1 }, value: { n: 2 } },
          { put: 'users/u2', value: { n: 2 } },
          { put: 'users/u3', value: unstorable },
        ]),
      ).rejects.toThrow('cannot serialize');
      expect(await kv.get('users/u1')).toEqual({ n: 1 });
      expect(await kv.get('users/u2')).toBeNull();
      expect(await kv.get('users/u3')).toBeNull();
    });

    it('transact: rejects malformed transactions', async () => {
      const { kv } = await setup();
      const many = Array.from({ length: 26 }, (_, i) => ({ put: `bulk/k${i}`, value: i }));
      await expect(kv.transact(many)).rejects.toThrow(/at most 25/);
      await expect(kv.transact(many.slice(0, 24), [{ key: 'a/b', equals: 1 }])).resolves.toEqual({
        ok: false,
        reason: 'condition',
        index: 0,
      });
      await expect(kv.transact(many.slice(0, 25), [{ key: 'a/b', equals: 1 }])).rejects.toThrow(
        /at most 25/,
      );
      await expect(kv.transact([])).rejects.toThrow();
      await expect(
        kv.transact([
          { put: 'a/b', value: 1 },
          { delete: 'a/b', ifValue: 1 },
        ]),
      ).rejects.toThrow(/only once/);
      await expect(
        kv.transact([{ put: 'a/b', value: 1 }], [{ key: 'a/b', equals: 1 }]),
      ).rejects.toThrow(/only once/);
      await expect(
        kv.transact([{ put: 'a/b', value: 1, ifAbsent: true, ifValue: 2 }]),
      ).rejects.toThrow();
      await expect(kv.transact([{ put: '../x', value: 1 }])).rejects.toThrow();
      expect(await kv.list('bulk/')).toEqual([]);
    });

    it('transact: a fenced write never lands after its fence moved on', async () => {
      const { kv } = await setup();
      for (let round = 0; round < 15; round++) {
        const fence = `locks/r${round}`;
        const data = `data/r${round}`;
        await kv.set(fence, { token: 'A' });
        // Writer A writes under its fence while B takes the fence over and
        // then writes. Whatever the order, B's write is the last one.
        const [fenced] = await Promise.all([
          kv.transact([{ put: data, value: 'A' }], [{ key: fence, equals: { token: 'A' } }]),
          (async () => {
            expect(await kv.setIfValue(fence, { token: 'A' }, { token: 'B' })).toBe(true);
            await kv.set(data, 'B');
          })(),
        ]);
        expect(await kv.get(data), `round ${round}, A ${JSON.stringify(fenced)}`).toBe('B');
        expect(await kv.get(fence)).toEqual({ token: 'B' });
      }
    });

    it('transact: of racing transactions on overlapping keys, exactly one wins each round', async () => {
      const { kv } = await setup();
      for (let round = 0; round < 10; round++) {
        const lock = `locks/x${round}`;
        // In opposite key orders, so a careless lock order would deadlock.
        const results = await Promise.all(
          Array.from({ length: 4 }, (_, i) =>
            kv.transact(
              i % 2 === 0
                ? [
                    { put: lock, ifAbsent: true, value: { by: i } },
                    { put: `claims/r${round}w${i}`, value: i },
                  ]
                : [
                    { put: `claims/r${round}w${i}`, value: i },
                    { put: lock, ifAbsent: true, value: { by: i } },
                  ],
            ),
          ),
        );
        const winners = results.flatMap((result, i) => (result.ok ? [i] : []));
        expect(winners).toHaveLength(1);
        expect(await kv.get(lock)).toEqual({ by: winners[0] });
        const claims = await kv.list('claims/');
        expect(claims.filter((key) => key.startsWith(`claims/r${round}w`))).toEqual([
          `claims/r${round}w${winners[0] ?? ''}`,
        ]);
      }
    });

    it('transact: a racing take or delete cannot be undone by a transaction', async () => {
      const { kv } = await setup();
      for (let round = 0; round < 15; round++) {
        const key = `users/r${round}`;
        await kv.set(key, { n: 0 });
        const [written, taken] = await Promise.all([
          kv.transact([{ put: key, ifValue: { n: 0 }, value: { n: 1 } }]),
          kv.take(key),
        ]);
        // Either the take came last (it got n: 1 or n: 0 and the key is gone)
        // or the transaction came last and failed: the key is never back.
        expect(taken, `round ${round}`).not.toBeNull();
        expect(await kv.get(key)).toBeNull();
        if (written.ok) expect(taken).toEqual({ n: 1 });
      }
    });

    it('keeps keys that differ only in case apart', async () => {
      const { kv } = await setup();
      await kv.set('posts/AbCdEfGhI', { v: 'upper' });
      await kv.set('posts/abcdefghi', { v: 'lower' });
      expect(await kv.get('posts/AbCdEfGhI')).toEqual({ v: 'upper' });
      expect(await kv.get('posts/abcdefghi')).toEqual({ v: 'lower' });
      expect(await kv.list('posts/')).toEqual(['posts/AbCdEfGhI', 'posts/abcdefghi']);
    });

    it('handles keys with colons, dashes, underscores and unicode', async () => {
      const { kv } = await setup();
      const keys = ['handles/x:rico_kahler', 'handles/local:a-b_c', 'handles/local:über'];
      for (const key of keys) await kv.set(key, { key });
      for (const key of keys) expect(await kv.get(key)).toEqual({ key });
      expect(await kv.list('handles/')).toEqual([...keys].sort());
    });

    it('rejects invalid keys and prefixes', async () => {
      const { kv } = await setup();
      await expect(kv.get('../etc/passwd')).rejects.toThrow();
      await expect(kv.set('/absolute', {})).rejects.toThrow();
      await expect(kv.set('a//b', {})).rejects.toThrow();
      await expect(kv.list('no-slash')).rejects.toThrow();
    });
  });
}

export function blobContract(name: string, create: () => BlobStore | Promise<BlobStore>): void {
  describe(`BlobStore contract: ${name}`, () => {
    it('returns null for a missing key', async () => {
      const blobs = await create();
      expect(await blobs.get('posts/missing99')).toBeNull();
    });

    it('stores strings as UTF-8 and returns bytes', async () => {
      const blobs = await create();
      const html = '<!doctype html><p>héllo 👋</p>';
      await blobs.put('posts/abc123xyz', html, { contentType: 'text/html; charset=utf-8' });
      const bytes = await blobs.get('posts/abc123xyz');
      expect(bytes).toBeInstanceOf(Uint8Array);
      expect(new TextDecoder().decode(bytes ?? new Uint8Array())).toBe(html);
    });

    it('round-trips binary data exactly', async () => {
      const blobs = await create();
      const data = new Uint8Array(256).map((_, i) => i);
      await blobs.put('content/abc123xyz.json', data);
      expect(await blobs.get('content/abc123xyz.json')).toEqual(data);
    });

    it('overwrites, deletes, and deleting a missing key is fine', async () => {
      const blobs = await create();
      await blobs.put('posts/abc123xyz', 'one');
      await blobs.put('posts/abc123xyz', 'two');
      expect(new TextDecoder().decode((await blobs.get('posts/abc123xyz')) ?? undefined)).toBe(
        'two',
      );
      await blobs.delete('posts/abc123xyz');
      expect(await blobs.get('posts/abc123xyz')).toBeNull();
      await expect(blobs.delete('posts/abc123xyz')).resolves.toBeUndefined();
    });

    it('put-if-absent writes once', async () => {
      const blobs = await create();
      expect(await blobs.putIfAbsent('posts/abc123xyz', 'first')).toBe(true);
      expect(await blobs.putIfAbsent('posts/abc123xyz', 'second')).toBe(false);
      expect(new TextDecoder().decode((await blobs.get('posts/abc123xyz')) ?? undefined)).toBe(
        'first',
      );
      const racing = await Promise.all(
        ['a', 'b', 'c'].map((body) => blobs.putIfAbsent('posts/race00000', body)),
      );
      expect(racing.filter(Boolean)).toHaveLength(1);
    });

    it('reads the body with its ETag and metadata', async () => {
      const blobs = await create();
      expect(await blobs.read('posts/missing00')).toBeNull();
      await blobs.put('posts/abc123xyz', 'hello', {
        contentType: 'text/html; charset=utf-8',
        cacheControl: 'public, max-age=60',
        metadata: { 'lt-write-id': 'w-1' },
      });
      const object = await blobs.read('posts/abc123xyz');
      expect(new TextDecoder().decode(object?.body)).toBe('hello');
      // The quoted MD5 of the body, like an S3 single-part ETag.
      expect(object?.etag).toBe('"5d41402abc4b2a76b9719d911017c592"');
      expect(object?.metadata).toEqual({ 'lt-write-id': 'w-1' });
      expect(object?.contentType).toBe('text/html; charset=utf-8');
      expect(object?.cacheControl).toBe('public, max-age=60');
    });

    it('conditional write: if-none-match * and if-match etag', async () => {
      const blobs = await create();
      expect(
        await blobs.write('posts/abc123xyz', 'v1', {
          ifNoneMatch: '*',
          metadata: { 'lt-write-id': 'a' },
        }),
      ).toBe(true);
      expect(await blobs.write('posts/abc123xyz', 'v2', { ifNoneMatch: '*' })).toBe(false);
      const first = await blobs.read('posts/abc123xyz');
      expect(
        await blobs.write('posts/abc123xyz', 'v2', {
          ifMatch: first?.etag ?? '',
          metadata: { 'lt-write-id': 'b' },
        }),
      ).toBe(true);
      // The old ETag no longer matches: a second writer that read v1 loses.
      expect(await blobs.write('posts/abc123xyz', 'v3', { ifMatch: first?.etag ?? '' })).toBe(
        false,
      );
      const second = await blobs.read('posts/abc123xyz');
      expect(new TextDecoder().decode(second?.body)).toBe('v2');
      expect(second?.metadata).toEqual({ 'lt-write-id': 'b' });
      expect(await blobs.write('posts/missing00', 'x', { ifMatch: second?.etag ?? '' })).toBe(
        false,
      );
      expect(await blobs.get('posts/missing00')).toBeNull();
      // An unconditional write through write() also works.
      expect(await blobs.write('posts/plain0000', 'p', {})).toBe(true);
    });

    it('never resurrects an object that a racing conditional delete removed', async () => {
      const blobs = await create();
      for (let round = 0; round < 15; round++) {
        const key = `posts/race${String(round).padStart(5, '0')}`;
        await blobs.put(key, 'v0');
        const v0 = await blobs.read(key);
        const [deleted, written] = await Promise.all([
          blobs.deleteIfMatch(key, v0?.etag ?? ''),
          blobs.write(key, 'v1', { ifMatch: v0?.etag ?? '' }),
        ]);
        // Exactly one of the two conditional operations can win.
        expect(Number(deleted) + Number(written)).toBe(1);
        const after = await blobs.get(key);
        if (deleted) expect(after).toBeNull();
        else expect(new TextDecoder().decode(after ?? undefined)).toBe('v1');
      }
    });

    it('conditional delete: only at the expected ETag', async () => {
      const blobs = await create();
      await blobs.put('posts/abc123xyz', 'v1');
      const v1 = await blobs.read('posts/abc123xyz');
      await blobs.put('posts/abc123xyz', 'v2');
      expect(await blobs.deleteIfMatch('posts/abc123xyz', v1?.etag ?? '')).toBe(false);
      expect(await blobs.get('posts/abc123xyz')).not.toBeNull();
      const v2 = await blobs.read('posts/abc123xyz');
      expect(await blobs.deleteIfMatch('posts/abc123xyz', v2?.etag ?? '')).toBe(true);
      expect(await blobs.get('posts/abc123xyz')).toBeNull();
      expect(await blobs.deleteIfMatch('posts/abc123xyz', v2?.etag ?? '')).toBe(false);
    });

    it('keeps keys that differ only in case apart', async () => {
      const blobs = await create();
      await blobs.put('posts/AbCdEfGhI', 'upper');
      await blobs.put('posts/abcdefghi', 'lower');
      expect(new TextDecoder().decode((await blobs.get('posts/AbCdEfGhI')) ?? undefined)).toBe(
        'upper',
      );
      expect(new TextDecoder().decode((await blobs.get('posts/abcdefghi')) ?? undefined)).toBe(
        'lower',
      );
    });

    it('rejects invalid keys', async () => {
      const blobs = await create();
      await expect(blobs.put('../escape', 'x')).rejects.toThrow();
      await expect(blobs.get('posts/../../etc')).rejects.toThrow();
      await expect(blobs.writeVersion('../escape', 'x')).rejects.toThrow();
      await expect(blobs.deleteVersion('posts/../../etc', 'v')).rejects.toThrow();
    });

    const text = (object: { body: Uint8Array } | null) =>
      object ? new TextDecoder().decode(object.body) : null;

    it('versions: every write has its own version id, even with the same bytes', async () => {
      const blobs = await create();
      const key = 'posts/abc123xyz';
      const first = await blobs.writeVersion(key, 'same', { metadata: { 'lt-write-id': 'a' } });
      expect(first?.versionId).toEqual(expect.any(String));
      const afterFirst = await blobs.read(key);
      expect(afterFirst?.versionId).toBe(first?.versionId);
      expect(afterFirst?.metadata).toEqual({ 'lt-write-id': 'a' });
      const second = await blobs.writeVersion(key, 'same');
      expect(second?.versionId).not.toBe(first?.versionId);
      const afterSecond = await blobs.read(key);
      expect(afterSecond?.versionId).toBe(second?.versionId);
      expect(afterSecond?.etag).toBe(afterFirst?.etag);
      // Plain put makes versions too.
      await blobs.put(key, 'plain');
      const third = await blobs.read(key);
      expect(third?.versionId).toEqual(expect.any(String));
      expect([first?.versionId, second?.versionId]).not.toContain(third?.versionId);
    });

    it('versions: reads the requested version and its own metadata', async () => {
      const blobs = await create();
      const key = 'posts/abc123xyz';
      const first = await blobs.writeVersion(key, 'earlier', {
        metadata: { 'lt-write-id': 'first' },
      });
      const second = await blobs.writeVersion(key, 'current');
      const earlier = await blobs.read(key, first?.versionId);
      expect(text(earlier)).toBe('earlier');
      expect(earlier?.versionId).toBe(first?.versionId);
      expect(earlier?.metadata).toEqual({ 'lt-write-id': 'first' });
      expect((await blobs.read(key))?.versionId).toBe(second?.versionId);
      expect(await blobs.read(key, 'missing-version')).toBeNull();
    });

    it('versions: writeVersion has the same conditions as write', async () => {
      const blobs = await create();
      const key = 'posts/abc123xyz';
      const created = await blobs.writeVersion(key, 'v1', {
        ifNoneMatch: '*',
        contentType: 'text/html; charset=utf-8',
        cacheControl: 'public, max-age=60',
        metadata: { 'lt-write-id': 'w1' },
      });
      expect(created).not.toBeNull();
      expect(await blobs.writeVersion(key, 'v2', { ifNoneMatch: '*' })).toBeNull();
      const v1 = await blobs.read(key);
      expect(v1).toMatchObject({
        versionId: created?.versionId,
        contentType: 'text/html; charset=utf-8',
        cacheControl: 'public, max-age=60',
        metadata: { 'lt-write-id': 'w1' },
      });
      const replaced = await blobs.writeVersion(key, 'v2', { ifMatch: v1?.etag ?? '' });
      expect(replaced).not.toBeNull();
      expect(await blobs.writeVersion(key, 'v3', { ifMatch: v1?.etag ?? '' })).toBeNull();
      expect(
        await blobs.writeVersion('posts/missing00', 'x', { ifMatch: v1?.etag ?? '' }),
      ).toBeNull();
      expect(await blobs.read('posts/missing00')).toBeNull();
      expect(text(await blobs.read(key))).toBe('v2');
      // Of several racing conditional writes, exactly one wins.
      const v2 = await blobs.read(key);
      const racing = await Promise.all(
        ['a', 'b', 'c'].map((body) => blobs.writeVersion(key, body, { ifMatch: v2?.etag ?? '' })),
      );
      expect(racing.filter(Boolean)).toHaveLength(1);
    });

    it('versions: deleting the current version brings back the one before it', async () => {
      const blobs = await create();
      const key = 'posts/abc123xyz';
      const v1 = await blobs.writeVersion(key, 'one', {
        contentType: 'text/plain',
        metadata: { 'lt-write-id': 'one' },
      });
      const before = await blobs.read(key);
      const v2 = await blobs.writeVersion(key, 'two', { metadata: { 'lt-write-id': 'two' } });
      await blobs.deleteVersion(key, v2?.versionId ?? '');
      const after = await blobs.read(key);
      expect(text(after)).toBe('one');
      expect(after).toEqual(before);
      expect(after?.versionId).toBe(v1?.versionId);
      expect(new TextDecoder().decode((await blobs.get(key)) ?? undefined)).toBe('one');
      // Deleting the only version left removes the key.
      await blobs.deleteVersion(key, v1?.versionId ?? '');
      expect(await blobs.read(key)).toBeNull();
      expect(await blobs.get(key)).toBeNull();
      // And the key can be created again.
      expect(await blobs.writeVersion(key, 'fresh', { ifNoneMatch: '*' })).not.toBeNull();
    });

    it('versions: deleting an older version leaves the current one alone', async () => {
      const blobs = await create();
      const key = 'posts/abc123xyz';
      const v1 = await blobs.writeVersion(key, 'one');
      const v2 = await blobs.writeVersion(key, 'two');
      const v3 = await blobs.writeVersion(key, 'three');
      const current = await blobs.read(key);
      await blobs.deleteVersion(key, v2?.versionId ?? '');
      expect(await blobs.read(key)).toEqual(current);
      // With v2 gone for good, removing v3 falls back to v1.
      await blobs.deleteVersion(key, v3?.versionId ?? '');
      const fallback = await blobs.read(key);
      expect(text(fallback)).toBe('one');
      expect(fallback?.versionId).toBe(v1?.versionId);
    });

    it('versions: a concurrent write with the same bytes survives as its own version', async () => {
      const blobs = await create();
      const key = 'posts/abc123xyz';
      await blobs.put(key, 'original');
      // The migration writes its page; someone else then writes the very same bytes.
      const mine = await blobs.writeVersion(key, '<p>same</p>');
      const theirs = await blobs.writeVersion(key, '<p>same</p>');
      // Rolling back exactly my version keeps theirs current.
      await blobs.deleteVersion(key, mine?.versionId ?? '');
      const after = await blobs.read(key);
      expect(text(after)).toBe('<p>same</p>');
      expect(after?.versionId).toBe(theirs?.versionId);
    });

    it('versions: a missing version or key is not an error', async () => {
      const blobs = await create();
      await expect(blobs.deleteVersion('posts/missing00', 'nope')).resolves.toBeUndefined();
      await blobs.put('posts/abc123xyz', 'kept');
      const before = await blobs.read('posts/abc123xyz');
      const gone = await blobs.writeVersion('posts/other0000', 'x');
      await blobs.deleteVersion('posts/other0000', gone?.versionId ?? '');
      // Deleting it twice, or naming it under another key, changes nothing.
      await expect(
        blobs.deleteVersion('posts/other0000', gone?.versionId ?? ''),
      ).resolves.toBeUndefined();
      await blobs.deleteVersion('posts/abc123xyz', gone?.versionId ?? '');
      expect(await blobs.read('posts/abc123xyz')).toEqual(before);
    });

    it("versions: lists exactly this key's versions, newest first, with their metadata", async () => {
      const blobs = await create();
      const key = 'posts/abc123xyz';
      expect(await blobs.listVersions(key)).toEqual([]);
      const v1 = await blobs.writeVersion(key, 'one', { metadata: { 'lt-write-id': 'w-1' } });
      const v2 = await blobs.writeVersion(key, 'two', { metadata: { 'lt-write-id': 'w-2' } });
      await blobs.put(key, 'three');
      const v3 = (await blobs.read(key))?.versionId;
      // Keys that merely start the same, or are a prefix of it, are other keys.
      await blobs.put('posts/abc123xyz2', 'longer');
      await blobs.put('posts/abc123xy', 'shorter');
      await blobs.put('posts/abc123xyz.json', 'dotted');

      expect(await blobs.listVersions(key)).toEqual([
        { versionId: v3, current: true, metadata: {} },
        { versionId: v2?.versionId, current: false, metadata: { 'lt-write-id': 'w-2' } },
        { versionId: v1?.versionId, current: false, metadata: { 'lt-write-id': 'w-1' } },
      ]);
      expect(await blobs.listVersions('posts/abc123xy')).toHaveLength(1);

      // Removing the current version makes the one before it current.
      await blobs.deleteVersion(key, v3 ?? '');
      expect(await blobs.listVersions(key)).toEqual([
        { versionId: v2?.versionId, current: true, metadata: { 'lt-write-id': 'w-2' } },
        { versionId: v1?.versionId, current: false, metadata: { 'lt-write-id': 'w-1' } },
      ]);
      // Removing an older one leaves the current one current.
      await blobs.deleteVersion(key, v1?.versionId ?? '');
      expect(await blobs.listVersions(key)).toEqual([
        { versionId: v2?.versionId, current: true, metadata: { 'lt-write-id': 'w-2' } },
      ]);
    });

    it('versions: lists a long history completely and in order', async () => {
      const blobs = await create();
      const key = 'posts/abc123xyz';
      const written: string[] = [];
      for (let i = 0; i < 8; i++) {
        const version = await blobs.writeVersion(key, `v${i}`, { metadata: { n: String(i) } });
        written.push(version?.versionId ?? '');
      }
      await blobs.put('posts/abc123xyzz', 'another key after it');
      const listed = await blobs.listVersions(key);
      expect(listed.map((version) => version.versionId)).toEqual([...written].reverse());
      expect(listed.map((version) => version.metadata.n)).toEqual([
        '7',
        '6',
        '5',
        '4',
        '3',
        '2',
        '1',
        '0',
      ]);
      expect(listed.map((version) => version.current)).toEqual([
        true,
        ...Array.from({ length: 7 }, () => false),
      ]);
    });

    it('versions: after a plain delete no version is current', async () => {
      const blobs = await create();
      const key = 'posts/abc123xyz';
      await blobs.writeVersion(key, 'one');
      await blobs.writeVersion(key, 'two');
      await blobs.delete(key);
      // S3 keeps the old versions under a delete marker; the local stores
      // drop them. Either way nothing is current, and the key reads as gone.
      expect((await blobs.listVersions(key)).filter((version) => version.current)).toEqual([]);
      expect(await blobs.read(key)).toBeNull();
      const again = await blobs.writeVersion(key, 'three');
      const listed = await blobs.listVersions(key);
      expect(listed[0]).toEqual({ versionId: again?.versionId, current: true, metadata: {} });
      expect(listed.filter((version) => version.current)).toHaveLength(1);
    });

    it('versions: after a plain delete the key stays gone, whatever versions are removed', async () => {
      const blobs = await create();
      const key = 'posts/abc123xyz';
      const v1 = await blobs.writeVersion(key, 'one');
      const v2 = await blobs.writeVersion(key, 'two');
      await blobs.delete(key);
      await blobs.deleteVersion(key, v2?.versionId ?? '');
      expect(await blobs.read(key)).toBeNull();
      await blobs.deleteVersion(key, v1?.versionId ?? '');
      expect(await blobs.read(key)).toBeNull();
      // A new write after the delete, rolled back, leaves the key gone too.
      const v3 = await blobs.writeVersion(key, 'three', { ifNoneMatch: '*' });
      expect(v3).not.toBeNull();
      await blobs.deleteVersion(key, v3?.versionId ?? '');
      expect(await blobs.read(key)).toBeNull();
      // The same holds after a conditional delete.
      const v4 = await blobs.writeVersion(key, 'four');
      const v5 = await blobs.writeVersion(key, 'five');
      expect(await blobs.deleteIfMatch(key, (await blobs.read(key))?.etag ?? '')).toBe(true);
      await blobs.deleteVersion(key, v5?.versionId ?? '');
      await blobs.deleteVersion(key, v4?.versionId ?? '');
      expect(await blobs.read(key)).toBeNull();
    });
  });
}

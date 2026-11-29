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
    });
  });
}

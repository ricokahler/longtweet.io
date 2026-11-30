import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createFsStorage, EARLIER_LAYOUT_VERSION_ID, encodeSegment, fsRecoveryPending } from './fs';

// The read-only view of a data directory (createFsStorage(dir, now,
// { readOnly: true })): for tools that look at a directory without holding
// its lock, such as a migration dry run. It must change nothing on disk.

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'longtweet-readonly-'));
  dirs.push(dir);
  return dir;
}

/** Every file and directory under `dir`, with its size and mtime. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (at: string) => {
    for (const name of readdirSync(at)) {
      const full = path.join(at, name);
      const st = statSync(full);
      out[path.relative(dir, full)] = `${st.isDirectory() ? 'dir' : st.size}:${st.mtimeMs}`;
      if (st.isDirectory()) walk(full);
    }
  };
  walk(dir);
  return out;
}

const text = (bytes: Uint8Array | null | undefined) =>
  bytes ? new TextDecoder().decode(bytes) : null;

/** A directory with data, a blob in an earlier layout, and what a crash leaves. */
async function populated(now: () => number) {
  const dir = tempDir();
  const writable = createFsStorage(dir, now);
  await writable.kv.set('users/x-1', { id: 'x-1' });
  await writable.kv.set('sessions/old', { userId: 'x-1' }, { expiresAt: now() + 1_000 });
  await writable.blobs.put('posts/aaaaaaaaa', 'version one', { contentType: 'text/html' });
  await writable.blobs.put('posts/aaaaaaaaa', 'version two', { contentType: 'text/html' });
  // A blob in the layout before versions: its bytes, plus a sidecar.
  const old = path.join(dir, 'blobs', 'posts', `${encodeSegment('bbbbbbbbb')}.blob`);
  writeFileSync(old, 'old bytes');
  writeFileSync(`${old}.meta`, JSON.stringify({ contentType: 'text/plain', metadata: { a: 'b' } }));
  // What a crash can leave in the key-value store.
  const kv = path.join(dir, 'kv');
  mkdirSync(path.join(kv, '@tx'), { recursive: true });
  writeFileSync(path.join(kv, '@tx', '0001.intent'), JSON.stringify({ ops: [] }));
  writeFileSync(path.join(kv, 'users', 'x-2.json.abc.staged'), '{}');
  writeFileSync(path.join(kv, 'users', 'x-3.json.0123456789ab.tmp'), '{}');
  mkdirSync(path.join(kv, 'users', 'x-4.json.lock'));
  return dir;
}

describe('read-only fs storage', () => {
  it('reads what is there, changes nothing on disk (not even mtimes), and refuses every write', async () => {
    let clock = Date.parse('2026-12-01T00:00:00Z');
    const now = () => clock;
    const dir = await populated(now);
    clock += 2_000; // the session has expired
    const before = snapshot(dir);
    const view = createFsStorage(dir, now, { readOnly: true });

    expect(await view.kv.get('users/x-1')).toEqual({ id: 'x-1' });
    expect(await view.kv.get('sessions/old')).toBeNull();
    expect(await view.kv.list('users/')).toEqual(['users/x-1']);
    expect((await view.kv.getVersioned('users/x-1'))?.value).toEqual({ id: 'x-1' });
    expect((await view.kv.listPage('users/', { limit: 10 })).keys).toEqual(['users/x-1']);
    expect(text((await view.blobs.read('posts/aaaaaaaaa'))?.body)).toBe('version two');
    expect((await view.blobs.listVersions('posts/aaaaaaaaa')).length).toBe(2);
    // The earlier layout is read in memory, not converted.
    const old = await view.blobs.read('posts/bbbbbbbbb');
    expect(text(old?.body)).toBe('old bytes');
    expect(old).toMatchObject({
      versionId: EARLIER_LAYOUT_VERSION_ID,
      contentType: 'text/plain',
      metadata: { a: 'b' },
    });
    expect(await view.blobs.listVersions('posts/bbbbbbbbb')).toEqual([
      { versionId: EARLIER_LAYOUT_VERSION_ID, current: true, metadata: { a: 'b' } },
    ]);
    expect(text(await view.blobs.get('posts/bbbbbbbbb'))).toBe('old bytes');

    const writes: [string, () => Promise<unknown>][] = [
      ['kv.set', () => view.kv.set('users/x-9', {})],
      ['kv.setIfAbsent', () => view.kv.setIfAbsent('users/x-9', {})],
      ['kv.setIfValue', () => view.kv.setIfValue('users/x-1', { id: 'x-1' }, {})],
      ['kv.setIfVersion', () => view.kv.setIfVersion('users/x-1', {}, 'v')],
      ['kv.deleteIfValue', () => view.kv.deleteIfValue('users/x-1', { id: 'x-1' })],
      ['kv.delete', () => view.kv.delete('users/x-1')],
      ['kv.take', () => view.kv.take('users/x-1')],
      ['kv.transact', () => view.kv.transact([{ put: 'users/x-9', value: {} }])],
      ['blobs.put', () => view.blobs.put('posts/ccccccccc', 'x')],
      ['blobs.write', () => view.blobs.write('posts/ccccccccc', 'x', { ifNoneMatch: '*' })],
      ['blobs.writeVersion', () => view.blobs.writeVersion('posts/ccccccccc', 'x', {})],
      ['blobs.putIfAbsent', () => view.blobs.putIfAbsent('posts/ccccccccc', 'x')],
      ['blobs.delete', () => view.blobs.delete('posts/aaaaaaaaa')],
      ['blobs.deleteIfMatch', () => view.blobs.deleteIfMatch('posts/aaaaaaaaa', '"x"')],
      ['blobs.deleteVersion', () => view.blobs.deleteVersion('posts/aaaaaaaaa', 'abc')],
    ];
    for (const [name, write] of writes) {
      await expect(write(), name).rejects.toThrow(/read-only/);
    }
    expect(snapshot(dir)).toEqual(before);
  });

  it('lists what recovery would act on, touching none of it', async () => {
    const dir = await populated(Date.now);
    const before = snapshot(dir);
    expect(await fsRecoveryPending(dir)).toEqual([
      path.join('kv', '@tx', '0001.intent'),
      path.join('kv', 'users', 'x-2.json.abc.staged'),
      path.join('kv', 'users', 'x-3.json.0123456789ab.tmp'),
      path.join('kv', 'users', 'x-4.json.lock'),
    ]);
    expect(snapshot(dir)).toEqual(before);
    expect(await fsRecoveryPending(tempDir())).toEqual([]);
    expect(await fsRecoveryPending(path.join(dir, 'missing'))).toEqual([]);
  });
});

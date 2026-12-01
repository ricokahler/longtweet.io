// The migration lock as a fencing token, on every kind of store the
// migration writes to: the app's memory and fs adapters, and DynamoDB plus
// S3 (the fakes the app's own tests use).

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'vitest';
import { createMemoryStorage } from '../../../src/server/adapters';
import type { KvTransactResult } from '../../../src/server/adapters/types';
import { MIGRATION_LOCK_KEY, MIGRATION_LOCK_SKEW_MS } from '../../../src/server/maintenance';
import {
  claimServerPid,
  DataDirInUseError,
  readServerPid,
  SERVER_PID_FILE,
} from '../../../src/server/server-pid';
import { fakeDynamo, fakeS3 } from '../../../tests/aws-fakes';
import { backupFlags, testLedgerDeps } from './ledger-db';
import { migrateCli } from '../cli/migrate';
import { maintenanceCli } from '../cli/maintenance';
import {
  LockLost,
  readJournal,
  RunJournal,
  type JournalEntry,
  type WriteJournal,
} from '../load/journal';
import { applyUnits, deleteVersionChecked, fileUnit } from '../load/load';
import { LOCK_LEASE_MS, MigrationLock } from '../load/lock';
import { rollback } from '../load/rollback';
import { readRunManifest } from '../load/run-manifest';
import {
  AdapterMigrationStore,
  awsStore,
  kvWriteId,
  openFolderStore,
  PreflightError,
  s3ClientsFor,
  withoutMarker,
  type BlobWriteOptions,
  type MigrationStore,
} from '../load/store';
import { formatReport, runMigration } from '../run';
import { LocalSnapshot } from '../snapshot/store';
import type { PostRecord } from '../target/model';
import { must } from '../util/common';
import { legacyBucketSnapshot, tempDir } from './helpers';

function testClock() {
  const c = { wall: Date.parse('2026-12-01T00:00:00Z'), mono: 1_000 };
  return {
    now: () => c.wall,
    mono: () => c.mono,
    /** Both clocks move: a process frozen for this long. */
    advance(ms: number) {
      c.wall += ms;
      c.mono += ms;
    },
  };
}

interface Stack {
  /** Opens the store one run writes through. */
  open(owner: string): Promise<MigrationStore>;
  /** What an operator does before starting a successor to a run that looks dead. */
  takeOver(): Promise<void>;
}

const STACKS: { name: string; make: (now: () => number) => Promise<Stack> }[] = [
  {
    name: 'memory',
    make: (now) => {
      const storage = createMemoryStorage(now);
      return Promise.resolve({
        open: () => Promise.resolve(new AdapterMigrationStore('memory', storage)),
        takeOver: () => Promise.resolve(),
      });
    },
  },
  {
    name: 'folder (fs adapter)',
    make: async (now) => {
      const dir = await tempDir('stack');
      return {
        open: (owner) => openFolderStore(dir, { owner, now }),
        // The paused run still holds the folder's own lock file: it is removed
        // by hand, the way an operator would for a run they took for dead.
        takeOver: () => rm(path.join(dir, '.migration', 'lock')),
      };
    },
  },
  {
    name: 'aws (DynamoDB and S3 fakes)',
    make: (now) => {
      const dynamo = fakeDynamo();
      const s3 = fakeS3('longtweet-test-site');
      const clients = { dynamo: () => dynamo.client, s3: () => s3.client };
      return Promise.resolve({
        open: () =>
          Promise.resolve(
            awsStore('LongTweet-test-Table', 'longtweet-test-site', 'us-east-1', clients, now),
          ),
        takeOver: () => Promise.resolve(),
      });
    },
  },
];

async function journalFor(runId: string): Promise<RunJournal> {
  return RunJournal.create(path.join(await tempDir('run'), runId), {
    runId,
    startedAt: new Date().toISOString(),
    snapshot: { location: 'test' },
    target: 'test',
    targetSpec: { kind: 'folder', dir: 'test' },
  });
}

const WRITES = new Set([
  'kvCreate',
  'kvReplace',
  'kvDeleteIf',
  'kvTransact',
  'blobCreate',
  'blobReplace',
  'blobDeleteVersion',
]);
const CALLS = new Set([...WRITES, 'kvGet', 'blobGet', 'blobVersions']);

/**
 * A store that freezes at the first call `pauseAt` picks until `resume()`:
 * the process was stopped right there (SIGSTOP, a long GC pause, a laptop
 * lid). Counts the writes and deletes that land once it is resumed.
 */
function pausable(store: MigrationStore, pauseAt: (method: string, args: unknown[]) => boolean) {
  let paused = false;
  let pausedAt = '';
  let resumedYet = false;
  let reachedPause!: () => void;
  let resume!: () => void;
  const reached = new Promise<void>((r) => (reachedPause = r));
  const resumed = new Promise<void>((r) => (resume = r));
  const landedAfterResume: string[] = [];
  const proxy = new Proxy(store, {
    get(target, prop) {
      const member: unknown = Reflect.get(target, prop, target);
      if (typeof member !== 'function') return member;
      const fn = (member as (...a: unknown[]) => unknown).bind(target);
      if (typeof prop !== 'string' || !CALLS.has(prop)) return fn;
      return async (...args: unknown[]) => {
        if (!paused && pauseAt(prop, args)) {
          paused = true;
          pausedAt = String(args[0]);
          reachedPause();
        }
        if (paused) await resumed;
        const result = await fn(...args);
        const landed = prop === 'blobDeleteVersion' || (result !== false && result !== null);
        if (resumedYet && WRITES.has(prop) && landed) {
          landedAfterResume.push(`${prop} ${String(args[0])}`);
        }
        return result;
      };
    },
  });
  return {
    store: proxy,
    reached,
    resume: () => {
      resumedYet = true;
      resume();
    },
    landedAfterResume,
    /** The key of the call it froze at. */
    pausedAt: () => pausedAt,
  };
}

const isClaim = (method: string, args: unknown[]) =>
  (method === 'kvCreate' || method === 'kvReplace') &&
  String(args[0]).startsWith('posts/') &&
  (args[method === 'kvCreate' ? 1 : 2] as Partial<PostRecord> | null)?.state === 'publishing';

/**
 * Where run A is frozen: at a post's commit (a KV write), or at the read of
 * a page right before its PUT (after the post was claimed).
 */
const PAUSES: { name: string; at: () => (method: string, args: unknown[]) => boolean }[] = [
  {
    name: 'at its commit',
    at: () => (method, args) =>
      method === 'kvReplace' &&
      String(args[0]).startsWith('posts/') &&
      (args[1] as Partial<PostRecord> | null)?.state === 'publishing',
  },
  {
    name: 'right before a PUT',
    at: () => {
      const claimed = new Set<string>();
      return (method, args) => {
        if (isClaim(method, args)) claimed.add(String(args[0]));
        return method === 'blobGet' && claimed.has(String(args[0]));
      };
    },
  },
];

const lockOptions = (clock: ReturnType<typeof testClock>, runId: string) => ({
  runId,
  owner: 'migration',
  now: clock.now,
  monotonic: clock.mono,
  settleMs: 0,
  heartbeatMs: 3_600_000,
});

describe('the migration lock is a fencing token', () => {
  for (const s of STACKS) {
    for (const pause of PAUSES) {
      it(`${s.name}: a run paused ${pause.name}, past its lease, writes and deletes nothing after a successor took over`, async () => {
        const snap = await legacyBucketSnapshot();
        const clock = testClock();
        const stack = await s.make(clock.now);

        // Run A stops dead on its first post, one write at a time.
        const a = pausable(await stack.open('run-a'), pause.at());
        const lockA = await MigrationLock.acquire(a.store, lockOptions(clock, 'run-a'));
        const journalA = await journalFor('run-a');
        const runA = runMigration({
          reader: new LocalSnapshot(snap),
          target: a.store,
          targetDescription: s.name,
          journal: journalA,
          lock: lockA,
          concurrency: 1,
        }).then(
          () => null,
          (err: unknown) => err,
        );
        await a.reached;

        // Frozen for longer than its lease and the skew margin: the lock expires.
        clock.advance(LOCK_LEASE_MS + MIGRATION_LOCK_SKEW_MS + 1_000);

        // Run B takes the lock, with the next token, and runs to the end.
        await stack.takeOver();
        const storeB = await stack.open('run-b');
        const lockB = await MigrationLock.acquire(storeB, lockOptions(clock, 'run-b'));
        assert.equal(lockB.token, lockA.token + 1);
        const journalB = await journalFor('run-b');
        const b = await runMigration({
          reader: new LocalSnapshot(snap),
          target: storeB,
          targetDescription: s.name,
          journal: journalB,
          lock: lockB,
        });
        await journalB.close();
        assert.equal(b.report.ok, true, formatReport(b.report));

        // A wakes up. Nothing it sends lands, it deletes nothing, and it stops.
        a.resume();
        const stopped = await runA;
        await journalA.close();
        assert.ok(stopped instanceof LockLost, `run A stopped with ${String(stopped)}`);
        assert.deepEqual(a.landedAfterResume, [], 'nothing of A landed after it woke up');
        await lockA.release();
        assert.deepEqual(
          await storeB.kvGet(MIGRATION_LOCK_KEY),
          lockB.fence.equals,
          "A's release left B's lock alone",
        );
        await lockB.release();

        const entriesA = (await readJournal(path.join(journalA.dir, 'written.jsonl'))).entries;
        const entriesB = (await readJournal(path.join(journalB.dir, 'written.jsonl'))).entries;

        // The stack holds exactly what one clean run writes.
        const reference = new AdapterMigrationStore('memory', createMemoryStorage(clock.now));
        const journalRef = await journalFor('reference');
        await runMigration({
          reader: new LocalSnapshot(snap),
          target: reference,
          targetDescription: 'reference',
          journal: journalRef,
        });
        await journalRef.close();
        const keys = new Map<string, JournalEntry>();
        for (const e of [...entriesA, ...entriesB]) keys.set(`${e.store}:${e.key}`, e);
        for (const [id, e] of keys) {
          if (e.store === 'kv') {
            const value = await storeB.kvGet(e.key);
            assert.deepEqual(withoutMarker(value), withoutMarker(await reference.kvGet(e.key)), id);
            if (e.key.startsWith('posts/')) {
              assert.equal((value as PostRecord).state, 'live', `${id} is committed`);
            }
          } else {
            const bytes = async (store: MigrationStore) => {
              const blob = await store.blobGet(e.key);
              return blob ? Buffer.from(blob.body).toString('base64') : null;
            };
            assert.equal(await bytes(storeB), await bytes(reference), id);
          }
        }

        // The post A paused on: B wrote every blob of it again, as its own
        // versions, and those are served. A's versions stay in the history.
        const paused = a.pausedAt().slice('posts/'.length);
        for (const key of [`posts/${paused}`, `content/${paused}.json`]) {
          const versions = await storeB.blobVersions(key);
          assert.ok(
            must(versions.find((v) => v.current)).writeId?.startsWith('run-b:'),
            `${key} is served from B's version`,
          );
        }
        for (const e of entriesA.filter(
          (x) => x.unit === paused && x.store === 'blob' && x.versionId,
        )) {
          const mine = (await storeB.blobVersions(e.key)).find((v) => v.versionId === e.versionId);
          assert.equal(mine?.current, false, `${e.key}: A's version is only history`);
        }
        assert.ok(
          kvWriteId(await storeB.kvGet(`posts/${paused}`))?.startsWith('run-b:'),
          'and its record is B',
        );
        // Every KV value of A's that is still there was written before it paused.
        for (const e of entriesA.filter((x) => x.store === 'kv' && x.status !== 'done')) {
          assert.notEqual(
            kvWriteId(await storeB.kvGet(e.key)),
            e.writeId,
            `${e.key}: A's late write`,
          );
        }
        await a.store.close();
        await storeB.close();
      }, 60_000);
    }

    it(`${s.name}: a KV write fenced on a lock that was taken over is refused, atomically`, async () => {
      const clock = testClock();
      const stack = await s.make(clock.now);
      const storeA = await stack.open('run-a');
      const lockA = await MigrationLock.acquire(storeA, lockOptions(clock, 'run-a'));
      const fenceA = lockA.fence;
      assert.equal(await storeA.kvCreate('users/x-1', { id: 'x-1' }, { fence: fenceA }), true);

      clock.advance(LOCK_LEASE_MS + MIGRATION_LOCK_SKEW_MS + 1_000);
      await stack.takeOver();
      const storeB = await stack.open('run-b');
      const lockB = await MigrationLock.acquire(storeB, lockOptions(clock, 'run-b'));

      // Without the fence these would all succeed: the keys hold what A expects.
      await assert.rejects(
        storeA.kvCreate('users/x-2', { id: 'x-2' }, { fence: fenceA }),
        LockLost,
      );
      await assert.rejects(
        storeA.kvReplace(
          'users/x-1',
          await storeA.kvGet('users/x-1'),
          { id: 'x-1', late: true },
          {
            fence: fenceA,
          },
        ),
        LockLost,
      );
      await assert.rejects(
        storeA.kvDeleteIf('users/x-1', await storeA.kvGet('users/x-1'), { fence: fenceA }),
        LockLost,
      );
      assert.equal(await storeB.kvGet('users/x-2'), null);
      assert.deepEqual(await storeB.kvGet('users/x-1'), { id: 'x-1' });
      // The heartbeat of the old run fails too, and it stops for good.
      await lockA.refresh();
      assert.throws(() => lockA.assertHeld(), LockLost);
      // B's own fenced writes go through.
      assert.equal(await storeB.kvCreate('users/x-2', { id: 'x-2' }, { fence: lockB.fence }), true);
      await lockB.release();
      // Once released, a fence on it fails as well.
      await assert.rejects(storeB.kvCreate('users/x-3', {}, { fence: lockB.fence }), LockLost);
      await storeA.close();
      await storeB.close();
    });
  }
});

describe('taking the lock when the store cannot say whether it worked', () => {
  class UnknownOutcome extends AdapterMigrationStore {
    constructor(private readonly lands: boolean) {
      super('memory', createMemoryStorage());
    }
    override async kvTransact(
      ...args: Parameters<AdapterMigrationStore['kvTransact']>
    ): Promise<KvTransactResult> {
      if (this.lands) await super.kvTransact(...args);
      throw new Error('timeout: the outcome is unknown');
    }
  }

  it('reads the lock back: held if it landed, an error if it did not', async () => {
    const landed = new UnknownOutcome(true);
    const lock = await MigrationLock.acquire(landed, {
      runId: 'run-a',
      owner: 'migration',
      settleMs: 0,
    });
    assert.deepEqual(await landed.kvGet(MIGRATION_LOCK_KEY), lock.fence.equals);
    await lock.release();
    const lost = new UnknownOutcome(false);
    await assert.rejects(
      MigrationLock.acquire(lost, { runId: 'run-a', owner: 'migration', settleMs: 0 }),
      /outcome is unknown/,
    );
    assert.equal(await lost.kvGet(MIGRATION_LOCK_KEY), null);
  });
});

describe('version ids', () => {
  class NullVersions extends AdapterMigrationStore {
    override async blobCreate(key: string, body: Uint8Array, options: BlobWriteOptions) {
      const version = await super.blobCreate(key, body, options);
      // What S3 answers while the bucket's versioning is suspended.
      return version && { versionId: 'null' };
    }
  }

  it('a write answered with version id "null" stops the run', async () => {
    const snap = await legacyBucketSnapshot();
    const t = new NullVersions('memory', createMemoryStorage());
    const journal = await journalFor('run-null');
    await assert.rejects(
      runMigration({
        reader: new LocalSnapshot(snap),
        target: t,
        targetDescription: 'memory',
        journal,
      }),
      /version id "null", which names no single version/,
    );
    await journal.close();
    await assert.rejects(
      t.blobDeleteVersion('posts/x', 'null'),
      /refusing to delete version "null"/,
    );
  });

  it('rollback refuses a whole post whose journal names version "null", and changes none of it', async () => {
    const snap = await legacyBucketSnapshot();
    const t = new AdapterMigrationStore('memory', createMemoryStorage());
    const journal = await journalFor('run-a');
    await runMigration({
      reader: new LocalSnapshot(snap),
      target: t,
      targetDescription: 'memory',
      journal,
    });
    await journal.close();
    const manifest = await readRunManifest(path.join(journal.dir, 'written.jsonl'));
    const page = must(
      manifest.entries.find((e) => e.store === 'blob' && e.key === 'posts/bNoTitle7'),
    );
    page.versionId = 'null';
    const record = await t.kvGet('posts/bNoTitle7');
    const result = await rollback(manifest, { target: t });
    assert.deepEqual(
      result.refused
        .filter((r) => r.reason.startsWith('post bNoTitle7'))
        .map((r) => `${r.store}:${r.key}`)
        .sort(),
      [
        'blob:content/bNoTitle7.json',
        'blob:posts/bNoTitle7',
        'kv:posts/bNoTitle7',
        'kv:user-posts/x-9100000000000000001/bNoTitle7',
      ],
    );
    assert.deepEqual(await t.kvGet('posts/bNoTitle7'), record);
    assert.ok(await t.blobGet('posts/bNoTitle7'));
    assert.ok(await t.blobGet('content/bNoTitle7.json'));
  });
});

describe('rollback and the 30-day version window', () => {
  it('checks for the exact version this run replaced, not just any older one', async () => {
    const snap = await legacyBucketSnapshot();
    const t = new AdapterMigrationStore('memory', createMemoryStorage());
    const key = 'posts/bNoTitle7';
    const run = async (runId: string) => {
      const journal = await journalFor(runId);
      await runMigration({
        reader: new LocalSnapshot(snap),
        target: t,
        targetDescription: 'memory',
        journal,
      });
      await journal.close();
      return readRunManifest(path.join(journal.dir, 'written.jsonl'));
    };
    await run('run-one');
    const first = must(await t.blobGet(key));
    // Someone replaces the page; a repair run puts the rebuilt one back.
    await t.storage.blobs.put(key, 'replaced page', { contentType: 'text/html; charset=utf-8' });
    const replaced = must(await t.blobGet(key));
    const repair = await run('run-two');
    const page = must(repair.entries.find((e) => e.store === 'blob' && e.key === key));
    assert.equal(page.predecessorVersionId, replaced.versionId, 'journaled at write time');
    // The replaced page has expired, while the first run's, older still, has not.
    await t.storage.blobs.deleteVersion(key, replaced.versionId);
    assert.ok((await t.blobVersions(key)).some((v) => v.versionId === first.versionId));

    const record = await t.kvGet('posts/bNoTitle7');
    const result = await rollback(repair, { target: t });
    // The whole post, its rewritten content blob included.
    assert.deepEqual(result.refused.map((r) => `${r.store}:${r.key}`).sort(), [
      'blob:content/bNoTitle7.json',
      'blob:posts/bNoTitle7',
      'kv:posts/bNoTitle7',
    ]);
    assert.match(
      must(result.refused[0]).reason,
      new RegExp(`\\(${replaced.versionId}\\) no longer exists`),
    );
    assert.notEqual(
      must(await t.blobGet(key)).versionId,
      first.versionId,
      'the older page did not come back',
    );
    assert.deepEqual(await t.kvGet('posts/bNoTitle7'), record);
  });
});

describe('a run past half its lease is dead for good', () => {
  it('no heartbeat revives it: not one sent after, nor one whose answer came after', async () => {
    const clock = testClock();
    const store = new AdapterMigrationStore('memory', createMemoryStorage(clock.now));
    const late = await MigrationLock.acquire(store, lockOptions(clock, 'run-a'));
    clock.advance(LOCK_LEASE_MS / 2 + 1);
    await late.refresh();
    assert.throws(() => late.assertHeld(), LockLost, 'a heartbeat sent after the threshold');
    await late.release();

    // A heartbeat sent in time, whose answer only comes back past the threshold.
    class SlowAnswer extends AdapterMigrationStore {
      override async kvReplace(...args: Parameters<AdapterMigrationStore['kvReplace']>) {
        const ok = await super.kvReplace(...args);
        clock.advance(LOCK_LEASE_MS / 2);
        return ok;
      }
    }
    const slow = new SlowAnswer('memory', createMemoryStorage(clock.now));
    const lock = await MigrationLock.acquire(slow, lockOptions(clock, 'run-b'));
    clock.advance(LOCK_LEASE_MS / 4);
    await lock.refresh();
    assert.throws(() => lock.assertHeld(), LockLost);
    // And it stays dead, whatever heartbeats follow.
    await lock.refresh();
    await assert.rejects(lock.verify(), LockLost);
    await lock.release();
  });
});

describe('legacy site files are append-only', () => {
  it('a legacy file with other content is never replaced, and a rollback never deletes one', async () => {
    const snap = await legacyBucketSnapshot();
    const t = new AdapterMigrationStore('memory', createMemoryStorage());
    const key = 'legacy/lighthouse-vs.jpg';
    await t.storage.blobs.put(key, 'someone else', { contentType: 'image/jpeg' });
    const journal = await journalFor('run-a');
    const { report } = await runMigration({
      reader: new LocalSnapshot(snap),
      target: t,
      targetDescription: 'memory',
      journal,
    });
    await journal.close();
    assert.equal(report.ok, false, 'the run says so');
    assert.equal(Buffer.from(must(await t.blobGet(key)).body).toString(), 'someone else');
    const manifest = await readRunManifest(path.join(journal.dir, 'written.jsonl'));
    assert.ok(!manifest.entries.some((e) => e.key === key), 'it was never even attempted');
    // The files the run did create stay after a rollback.
    const files = manifest.entries.filter((e) => e.unitKind === 'file');
    assert.ok(files.length > 0);
    const result = await rollback(manifest, { target: t });
    assert.deepEqual(result.appendOnly.map((r) => r.key).sort(), files.map((e) => e.key).sort());
    for (const e of files) assert.ok(await t.blobGet(e.key), `${e.key} is kept`);
  });
});

describe('a run writes every blob of a post as its own', () => {
  it("a successor never adopts a page the stopped run left, so the stopped run's rollback cannot take it", async () => {
    const snap = await legacyBucketSnapshot();
    const t = new AdapterMigrationStore('memory', createMemoryStorage());
    // Run A claims a post, writes its blobs, and dies before the commit.
    class DiesAtCommit extends AdapterMigrationStore {
      override async kvReplace(...args: Parameters<AdapterMigrationStore['kvReplace']>) {
        const [key, expected] = args;
        if (key.startsWith('posts/') && (expected as Partial<PostRecord>).state === 'publishing') {
          throw new LockLost('the process died here');
        }
        return super.kvReplace(...args);
      }
    }
    const a = new DiesAtCommit('memory', t.storage);
    const journalA = await journalFor('run-a');
    await assert.rejects(
      runMigration({
        reader: new LocalSnapshot(snap),
        target: a,
        targetDescription: 'memory',
        journal: journalA,
        concurrency: 1,
      }),
      LockLost,
    );
    await journalA.close();
    const manifestA = await readRunManifest(path.join(journalA.dir, 'written.jsonl'));
    const orphan = must(manifestA.entries.find((e) => e.store === 'blob' && e.unitKind === 'post'));
    const orphanVersion = must(await t.blobGet(orphan.key)).versionId;

    // Run B finishes the job: the same bytes, written again as B's own version.
    const journalB = await journalFor('run-b');
    const b = await runMigration({
      reader: new LocalSnapshot(snap),
      target: t,
      targetDescription: 'memory',
      journal: journalB,
    });
    await journalB.close();
    assert.equal(b.report.ok, true, formatReport(b.report));
    const served = must(await t.blobGet(orphan.key));
    assert.notEqual(served.versionId, orphanVersion);
    assert.ok(served.writeId?.startsWith('run-b:'));

    // Rolling back A now leaves B's post whole. (A's commit has no outcome,
    // so A's rollback refuses the post outright.)
    const result = await rollback(manifestA, { target: t });
    assert.ok(result.refused.some((r) => r.key === orphan.key));
    assert.equal(must(await t.blobGet(orphan.key)).versionId, served.versionId);
    assert.ok(await t.kvGet(`posts/${orphan.unit}`));
  });

  it('rollback deletes a version only if it carries its own write id', async () => {
    const snap = await legacyBucketSnapshot();
    const t = new AdapterMigrationStore('memory', createMemoryStorage());
    const journal = await journalFor('run-a');
    await runMigration({
      reader: new LocalSnapshot(snap),
      target: t,
      targetDescription: 'memory',
      journal,
    });
    await journal.close();
    const manifest = await readRunManifest(path.join(journal.dir, 'written.jsonl'));
    const page = must(
      manifest.entries.find((e) => e.store === 'blob' && e.key === 'posts/bNoTitle7'),
    );
    // Someone else's version, and a journal that (wrongly) names it.
    await t.storage.blobs.put(page.key, 'the app', { contentType: 'text/html; charset=utf-8' });
    const theirs = must(await t.blobGet(page.key)).versionId;
    page.versionId = theirs;
    await rollback(manifest, { target: t });
    assert.ok((await t.blobVersions(page.key)).some((v) => v.versionId === theirs));
  });
});

describe('rollback and writes without an outcome', () => {
  it('refuses the post from the journal alone, before any listing: a listing error cannot hide it', async () => {
    const snap = await legacyBucketSnapshot();
    const memory = createMemoryStorage();
    const journal = await journalFor('run-a');
    await runMigration({
      reader: new LocalSnapshot(snap),
      target: new AdapterMigrationStore('memory', memory),
      targetDescription: 'memory',
      journal,
    });
    await journal.close();
    const manifest = await readRunManifest(path.join(journal.dir, 'written.jsonl'));
    // The page write's outcome was never journaled.
    const page = must(
      manifest.entries.find((e) => e.store === 'blob' && e.key === 'posts/bNoTitle7'),
    );
    page.status = 'ambiguous';
    delete page.versionId;
    let listed = 0;
    class BrokenListing extends AdapterMigrationStore {
      override blobVersions(key: string) {
        if (key.endsWith('bNoTitle7.json') || key === 'posts/bNoTitle7') {
          listed++;
          return Promise.reject(new Error('listing failed'));
        }
        return super.blobVersions(key);
      }
    }
    const result = await rollback(manifest, { target: new BrokenListing('memory', memory) });
    assert.equal(listed, 0, 'nothing of the post was listed');
    assert.deepEqual(
      result.refused
        .filter((r) => r.reason.startsWith('post bNoTitle7'))
        .map((r) => `${r.store}:${r.key}`)
        .sort(),
      [
        'blob:content/bNoTitle7.json',
        'blob:posts/bNoTitle7',
        'kv:posts/bNoTitle7',
        'kv:user-posts/x-9100000000000000001/bNoTitle7',
      ],
    );
    assert.match(
      must(result.refused.find((r) => r.key === 'posts/bNoTitle7')).reason,
      /no outcome/,
    );
  });
});

describe('the version a write replaced', () => {
  it('is read right before the PUT; if it is not right below ours after, rollback refuses the post', async () => {
    const snap = await legacyBucketSnapshot();
    const memory = createMemoryStorage();
    const t = new AdapterMigrationStore('memory', memory);
    const run = async (store: MigrationStore, runId: string) => {
      const journal = await journalFor(runId);
      await runMigration({
        reader: new LocalSnapshot(snap),
        target: store,
        targetDescription: 'memory',
        journal,
      });
      await journal.close();
      return readRunManifest(path.join(journal.dir, 'written.jsonl'));
    };
    await run(t, 'run-one');
    const key = 'posts/bNoTitle7';
    await memory.blobs.put(key, 'replaced page', { contentType: 'text/html; charset=utf-8' });
    const replaced = must(await t.blobGet(key)).versionId;
    // Right after the repair's PUT, before it lists the versions, the version
    // it replaced disappears.
    class LosesPredecessor extends AdapterMigrationStore {
      override async blobReplace(...args: Parameters<AdapterMigrationStore['blobReplace']>) {
        const version = await super.blobReplace(...args);
        if (args[0] === key) await memory.blobs.deleteVersion(key, replaced);
        return version;
      }
    }
    const repair = await run(new LosesPredecessor('memory', memory), 'run-two');
    const page = must(repair.entries.find((e) => e.store === 'blob' && e.key === key));
    assert.equal(page.previous?.versionId, replaced, 'the version read right before the PUT');
    assert.equal(page.predecessorUnconfirmed, true);
    assert.equal(
      page.predecessorVersionId,
      undefined,
      'the older version below is not recorded as it',
    );

    const before = must(await t.blobGet(key)).versionId;
    const result = await rollback(repair, { target: t });
    assert.ok(result.refused.some((r) => r.key === key && r.store === 'blob'));
    assert.ok(result.refused.some((r) => r.key === key && r.store === 'kv'));
    assert.equal(
      must(await t.blobGet(key)).versionId,
      before,
      'the older version did not come back',
    );
  });

  it('is checked for every replaced blob, current or not', async () => {
    const snap = await legacyBucketSnapshot();
    const t = new AdapterMigrationStore('memory', createMemoryStorage());
    const run = async (runId: string) => {
      const journal = await journalFor(runId);
      await runMigration({
        reader: new LocalSnapshot(snap),
        target: t,
        targetDescription: 'memory',
        journal,
      });
      await journal.close();
      return readRunManifest(path.join(journal.dir, 'written.jsonl'));
    };
    await run('run-one');
    const key = 'content/bNoTitle7.json';
    await t.storage.blobs.put('posts/bNoTitle7', 'replaced page', {
      contentType: 'text/html; charset=utf-8',
    });
    const repair = await run('run-two');
    const content = must(repair.entries.find((e) => e.store === 'blob' && e.key === key));
    // Someone writes the content on top of ours, then the version ours replaced expires.
    await t.storage.blobs.put(key, '{}', { contentType: 'application/json; charset=utf-8' });
    await t.storage.blobs.deleteVersion(key, must(content.previous?.versionId));
    const result = await rollback(repair, { target: t });
    assert.ok(
      result.refused.some((r) => r.key === key),
      'refused although ours is not current',
    );
    assert.ok(result.refused.some((r) => r.key === 'posts/bNoTitle7' && r.store === 'kv'));
  });
});

describe('a folder dry run changes nothing', () => {
  /** Every file and directory under `dir`, with its size and mtime. */
  async function snapshotOf(dir: string): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    const walk = async (at: string) => {
      for (const name of await readdir(at)) {
        const full = path.join(at, name);
        const st = await stat(full);
        out[path.relative(dir, full)] = `${st.isDirectory() ? 'dir' : st.size}:${st.mtimeMs}`;
        if (st.isDirectory()) await walk(full);
      }
    };
    await walk(dir);
    return out;
  }

  async function cli(argv: string[]) {
    const errors: string[] = [];
    const lines: string[] = [];
    const real = console.error;
    console.error = (line: unknown) => void errors.push(String(line));
    try {
      const code = await migrateCli([...argv, ...backupFlags], {
        ...(await testLedgerDeps()),
        log: (l) => void lines.push(l),
        lockSettleMs: 0,
      });
      return { code, errors: errors.join('\n'), out: lines.join('\n') };
    } finally {
      console.error = real;
    }
  }

  async function enableMaintenance(dir: string) {
    assert.equal(
      await maintenanceCli(['on', '--target', `folder:${dir}`], {
        log: () => undefined,
        lockSettleMs: 0,
      }),
      0,
    );
  }

  it('beside a running server: no lock taken, nothing touched, and the plan printed', async () => {
    const snap = await legacyBucketSnapshot();
    const dir = await tempDir('stack');
    await enableMaintenance(dir);
    const run = await cli([
      '--snapshot',
      snap,
      '--target',
      `folder:${dir}`,
      '--report-dir',
      path.join(await tempDir('run'), 'r'),
    ]);
    assert.equal(run.code, 0, run.errors);
    const server = { pid: process.ppid, port: 3000, startedAt: 'now' };
    await writeFile(path.join(dir, SERVER_PID_FILE), JSON.stringify(server));
    const before = await snapshotOf(dir);
    const dry = await cli(['--snapshot', snap, '--target', `folder:${dir}`, '--dry-run']);
    assert.equal(dry.code, 0, dry.errors);
    assert.match(dry.out, /dry run, target unchanged/);
    assert.deepEqual(await snapshotOf(dir), before, 'names, sizes and mtimes are unchanged');
    assert.deepEqual(readServerPid(dir), server, "the server's lock is untouched");
  });

  it('refuses, naming them, while a crash is left to recover', async () => {
    const snap = await legacyBucketSnapshot();
    const dir = await tempDir('stack');
    await enableMaintenance(dir);
    const run = await cli([
      '--snapshot',
      snap,
      '--target',
      `folder:${dir}`,
      '--report-dir',
      path.join(await tempDir('run'), 'r'),
    ]);
    assert.equal(run.code, 0, run.errors);
    await mkdir(path.join(dir, 'kv', '@tx'), { recursive: true });
    await writeFile(path.join(dir, 'kv', '@tx', '0001.intent'), JSON.stringify({ ops: [] }));
    const before = await snapshotOf(dir);
    const dry = await cli(['--snapshot', snap, '--target', `folder:${dir}`, '--dry-run']);
    assert.equal(dry.code, 2);
    assert.match(dry.errors, /leftovers of a crash.*kv\/@tx\/0001\.intent/s);
    assert.deepEqual(await snapshotOf(dir), before, 'nothing was recovered or removed');
  });
});

describe('S3 requests', () => {
  it('writes and deletes go through a client without SDK retries; reads keep theirs', async () => {
    const own = s3ClientsFor('us-east-1');
    assert.equal(await own.writes.config.maxAttempts(), 1);
    assert.ok((await own.reads.config.maxAttempts()) > 1);

    const fake = fakeS3('longtweet-test-site');
    const sent: string[] = [];
    const role = (name: string) =>
      new Proxy(fake.client, {
        get(target, prop) {
          if (prop === 'send') {
            return (command: object) => {
              sent.push(`${name} ${command.constructor.name}`);
              return target.send(command as Parameters<typeof target.send>[0]);
            };
          }
          return Reflect.get(target, prop, target) as unknown;
        },
      });
    const store = awsStore('LongTweet-test-Table', 'longtweet-test-site', 'us-east-1', {
      dynamo: () => fakeDynamo().client,
      s3: (_region, options) => role(options?.maxAttempts === 1 ? 'writes' : 'reads'),
    });
    const version = must(
      await store.blobCreate('posts/aaaaaaaaa', new TextEncoder().encode('x'), {}),
    );
    await store.blobGet('posts/aaaaaaaaa');
    await store.blobDeleteVersion('posts/aaaaaaaaa', version.versionId);
    assert.ok(sent.includes('writes PutObjectCommand'));
    assert.ok(sent.includes('writes DeleteObjectCommand'));
    assert.ok(sent.includes('reads GetObjectCommand'));
    assert.ok(!sent.some((c) => /^reads (Put|Delete)Object/.test(c)), sent.join(', '));
  });

  it('the run sends a PUT again only after S3 refused it, after a lease check, and never past its lease', async () => {
    const snap = await legacyBucketSnapshot();
    const key = 'posts/bNoTitle7';
    // An S3 error it returns before it stores anything: nothing was written.
    const refused = () =>
      Object.assign(new Error('The request signature we calculated does not match'), {
        name: 'SignatureDoesNotMatch',
        $metadata: { httpStatusCode: 403 },
      });
    for (const leaseRunsOut of [false, true]) {
      const clock = testClock();
      let attempts = 0;
      class Refusing extends AdapterMigrationStore {
        override async blobCreate(...args: Parameters<AdapterMigrationStore['blobCreate']>) {
          if (args[0] === key && ++attempts === 1) {
            if (leaseRunsOut) clock.advance(LOCK_LEASE_MS / 2 + 1);
            throw refused();
          }
          return super.blobCreate(...args);
        }
      }
      const t = new Refusing('memory', createMemoryStorage(clock.now));
      const lock = await MigrationLock.acquire(t, lockOptions(clock, 'run-a'));
      const journal = await journalFor('run-a');
      const run = runMigration({
        reader: new LocalSnapshot(snap),
        target: t,
        targetDescription: 'memory',
        journal,
        lock,
        concurrency: 1,
      });
      if (leaseRunsOut) {
        await assert.rejects(run, LockLost);
        assert.equal(attempts, 1, 'no second PUT once the lease is gone');
        assert.equal(await t.blobGet(key), null);
      } else {
        const { report } = await run;
        assert.equal(report.ok, true, formatReport(report));
        assert.equal(attempts, 2);
        assert.equal((await t.blobVersions(key)).length, 1, 'one version, not two');
      }
      await journal.close();
      await lock.release().catch(() => undefined);
    }
  });

  it('a two-worker request leaves at most one old PUT in flight at takeover', async () => {
    const clock = testClock();
    let allowPut!: () => void;
    const paused = new Promise<void>((resolve) => {
      allowPut = resolve;
    });
    let enteredPut!: () => void;
    const entered = new Promise<void>((resolve) => {
      enteredPut = resolve;
    });
    let inFlight = 0;
    let maxInFlight = 0;
    const landed: string[] = [];
    class InFlightPut extends AdapterMigrationStore {
      override async blobCreate(...args: Parameters<AdapterMigrationStore['blobCreate']>) {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        enteredPut();
        await paused;
        const written = await super.blobCreate(...args);
        if (written) landed.push(args[0]);
        inFlight--;
        return written;
      }
    }
    const target = new InFlightPut('memory', createMemoryStorage(clock.now));
    const lock = await MigrationLock.acquire(target, lockOptions(clock, 'run-a'));
    let seq = 0;
    const journal: WriteJournal = {
      runId: 'run-a',
      backup: () => Promise.resolve('backup'),
      intent: () => Promise.resolve({ seq: ++seq, writeId: `run-a:${seq}` }),
      outcome: () => Promise.resolve(),
    };
    const units = ['legacy/one.png', 'legacy/two.png'].map((key) =>
      fileUnit({ key, body: Buffer.from('example'), contentType: 'image/png' }),
    );
    const applying = applyUnits(units, { target, journal, lock }, 2);
    const stopped = assert.rejects(applying, LockLost);
    const takeover: { successor?: MigrationLock } = {};
    try {
      await entered;
      // Drain the queued worker work before taking the lock. An unbounded
      // sender would have submitted both requests to the simulated S3.
      await nextTurn();
      assert.equal(await target.kvDeleteIf(MIGRATION_LOCK_KEY, lock.fence.equals), true);
      takeover.successor = await MigrationLock.acquire(target, lockOptions(clock, 'run-b'));
      allowPut();
      await stopped;
      assert.equal(maxInFlight, 1);
      assert.deepEqual(landed, ['legacy/one.png']);
      assert.equal(await target.blobGet('legacy/two.png'), null);
    } finally {
      allowPut();
      await lock.release();
      await takeover.successor?.release();
    }
  });

  it('records a PUT as uncertain without committing when a successor takes the fence during the PUT', async () => {
    const snap = await legacyBucketSnapshot();
    const key = 'posts/bNoTitle7';
    const clock = testClock();
    const takeover: { successor?: MigrationLock } = {};
    class TakeoverDuringPut extends AdapterMigrationStore {
      override async blobCreate(...args: Parameters<AdapterMigrationStore['blobCreate']>) {
        const result = await super.blobCreate(...args);
        if (args[0] === key) {
          const holder = await this.kvGet(MIGRATION_LOCK_KEY);
          assert.equal(await this.kvDeleteIf(MIGRATION_LOCK_KEY, holder), true);
          takeover.successor = await MigrationLock.acquire(this, lockOptions(clock, 'run-b'));
        }
        return result;
      }
    }
    const target = new TakeoverDuringPut('memory', createMemoryStorage(clock.now));
    const lock = await MigrationLock.acquire(target, lockOptions(clock, 'run-a'));
    const journal = await journalFor('run-a');
    try {
      await assert.rejects(
        runMigration({
          reader: new LocalSnapshot(snap),
          target,
          targetDescription: 'memory',
          journal,
          lock,
          concurrency: 1,
        }),
        LockLost,
      );
      const { entries } = await readJournal(path.join(journal.dir, 'written.jsonl'));
      const page = must(entries.find((entry) => entry.store === 'blob' && entry.key === key));
      assert.equal(page.status, 'ambiguous');
      assert.equal(page.versionId, must(await target.blobGet(key)).versionId);
      assert.match(page.reason ?? '', /fence lost after/);
      assert.equal(((await target.kvGet(key)) as PostRecord).state, 'publishing');
      assert.ok(!entries.some((entry) => entry.key === key && entry.commit));
    } finally {
      await journal.close();
      await lock.release();
      await takeover.successor?.release();
    }
  });

  it('a timeout or unknown S3 error stops all PUTs even with two workers requested', async () => {
    const snap = await legacyBucketSnapshot();
    const key = 'posts/bNoTitle7';
    const s3Error = (name: string, httpStatusCode: number) =>
      Object.assign(new Error(name), { name, $metadata: { httpStatusCode } });
    for (const error of [
      () => new Error('socket hang up'),
      () => s3Error('RequestTimeout', 400),
      () => s3Error('InternalError', 500),
      () => s3Error('SlowDown', 503),
      () => s3Error('ServiceUnavailable', 503),
      () => s3Error('SomethingNewS3Says', 400),
    ]) {
      const sent: string[] = [];
      class Unclear extends AdapterMigrationStore {
        override async blobCreate(...args: Parameters<AdapterMigrationStore['blobCreate']>) {
          sent.push(args[0]);
          if (args[0] === key) {
            throw error();
          }
          return super.blobCreate(...args);
        }
      }
      const t = new Unclear('memory', createMemoryStorage());
      const journal = await journalFor('run-a');
      await assert.rejects(
        runMigration({
          reader: new LocalSnapshot(snap),
          target: t,
          targetDescription: 'memory',
          journal,
          concurrency: 2,
        }),
        /outcome is unknown and it may still land. Stopping all PUTs/,
      );
      await journal.close();
      assert.equal(sent.at(-1), key, 'no PUT followed the unknown outcome');
      assert.equal(sent.filter((k) => k === key).length, 1);
      const page = must(
        (await readJournal(path.join(journal.dir, 'written.jsonl'))).entries.find(
          (e) => e.store === 'blob' && e.key === key,
        ),
      );
      assert.equal(page.status, 'ambiguous');
      assert.equal((must(await t.kvGet('posts/bNoTitle7')) as PostRecord).state, 'publishing');
      assert.ok(
        await t.blobGet('content/bNoTitle7.json'),
        'the unknown PUT left the earlier content in place',
      );
    }
  });

  it('a commit that timed out is unknown even when a read shows the old value: nothing is undone, and it lands later', async () => {
    const snap = await legacyBucketSnapshot();
    const memory = createMemoryStorage();
    const key = 'posts/bNoTitle7';
    // The commit times out; the read right after still shows the claim; the
    // commit lands afterwards.
    let land: (() => Promise<boolean>) | null = null;
    class SlowCommit extends AdapterMigrationStore {
      override async kvReplace(...args: Parameters<AdapterMigrationStore['kvReplace']>) {
        const [k, expected] = args;
        if (k === key && (expected as Partial<PostRecord>).state === 'publishing' && !land) {
          land = () => super.kvReplace(...args);
          throw Object.assign(new Error('Socket timed out'), { name: 'TimeoutError' });
        }
        return super.kvReplace(...args);
      }
    }
    const journal = await journalFor('run-a');
    const { report } = await runMigration({
      reader: new LocalSnapshot(snap),
      target: new SlowCommit('memory', memory),
      targetDescription: 'memory',
      journal,
    });
    await journal.close();
    const failure = must(report.posts.failures.find((f) => f.id === 'bNoTitle7'));
    assert.match(failure.reason, /does not prove it was refused.*may still land/);
    const t = new AdapterMigrationStore('memory', memory);
    assert.equal((must(await t.kvGet(key)) as PostRecord).state, 'publishing', 'the old value');
    assert.ok(await t.blobGet(key), 'the blobs were kept');
    assert.ok(await t.blobGet('content/bNoTitle7.json'));
    // The commit lands now: the post is whole and live.
    assert.equal(await must(land as (() => Promise<boolean>) | null)(), true);
    assert.equal((must(await t.kvGet(key)) as PostRecord).state, 'live');
    const next = await journalFor('run-b');
    const again = await runMigration({
      reader: new LocalSnapshot(snap),
      target: t,
      targetDescription: 'memory',
      journal: next,
    });
    await next.close();
    assert.equal(again.report.ok, true, formatReport(again.report));
  });

  it('a commit DynamoDB refused outright is undone', async () => {
    const snap = await legacyBucketSnapshot();
    const key = 'posts/bNoTitle7';
    class Refused extends AdapterMigrationStore {
      override async kvReplace(...args: Parameters<AdapterMigrationStore['kvReplace']>) {
        const [k, expected] = args;
        if (k === key && (expected as Partial<PostRecord>).state === 'publishing') {
          throw Object.assign(new Error('One or more parameter values were invalid'), {
            name: 'ValidationException',
          });
        }
        return super.kvReplace(...args);
      }
    }
    const t = new Refused('memory', createMemoryStorage());
    const journal = await journalFor('run-a');
    const { report } = await runMigration({
      reader: new LocalSnapshot(snap),
      target: t,
      targetDescription: 'memory',
      journal,
    });
    await journal.close();
    const failure = must(report.posts.failures.find((f) => f.id === 'bNoTitle7'));
    assert.doesNotMatch(failure.reason, /left as it is/);
    assert.equal(await t.kvGet(key), null, 'the claim was undone');
    assert.equal(await t.blobGet(key), null, 'and the blobs');
  });

  it('a refused commit is journaled as not applied: after a failed cleanup, a rollback completes', async () => {
    const snap = await legacyBucketSnapshot();
    const memory = createMemoryStorage();
    const key = 'posts/bNoTitle7';
    let cleanupFails = true;
    class RefusedThenStuck extends AdapterMigrationStore {
      override async kvReplace(...args: Parameters<AdapterMigrationStore['kvReplace']>) {
        const [k, expected] = args;
        if (k === key && (expected as Partial<PostRecord>).state === 'publishing') {
          throw Object.assign(new Error('One or more parameter values were invalid'), {
            name: 'ValidationException',
          });
        }
        return super.kvReplace(...args);
      }
      override async blobDeleteVersion(k: string, versionId: string) {
        if (cleanupFails) throw new Error('the bucket is unreachable');
        return super.blobDeleteVersion(k, versionId);
      }
    }
    const t = new RefusedThenStuck('memory', memory);
    const journal = await journalFor('run-a');
    const { report } = await runMigration({
      reader: new LocalSnapshot(snap),
      target: t,
      targetDescription: 'memory',
      journal,
    });
    await journal.close();
    assert.ok(report.posts.failures.some((f) => f.id === 'bNoTitle7'));
    assert.ok(await t.blobGet(key), 'the cleanup failed: the page is still there');
    const manifest = await readRunManifest(path.join(journal.dir, 'written.jsonl'));
    const post = manifest.entries.filter((e) => e.unit === 'bNoTitle7');
    const commit = must(post.at(-1));
    assert.equal(commit.store, 'kv');
    assert.equal(commit.status, 'not-applied', 'the refusal is journaled');
    assert.ok(!post.some((e) => e.status === 'ambiguous'));

    // Later, with the bucket reachable again, the rollback finishes the job.
    cleanupFails = false;
    const result = await rollback(manifest, { target: t });
    assert.ok(!result.refused.some((r) => r.reason.startsWith('post bNoTitle7')));
    assert.equal(await t.blobGet(key), null);
    assert.equal(await t.blobGet('content/bNoTitle7.json'), null);
    assert.equal(await t.kvGet(key), null);
  });

  it('a commit that landed with its answer and its read-back both lost is left as is, and the next run finds it done', async () => {
    const snap = await legacyBucketSnapshot();
    const memory = createMemoryStorage();
    const key = 'posts/bNoTitle7';
    class LostCommit extends AdapterMigrationStore {
      #lost = false;
      override async kvReplace(...args: Parameters<AdapterMigrationStore['kvReplace']>) {
        const ok = await super.kvReplace(...args);
        const [k, expected] = args;
        if (k === key && (expected as Partial<PostRecord>).state === 'publishing') {
          this.#lost = true;
          throw new Error('timeout');
        }
        return ok;
      }
      override async kvGet(k: string) {
        if (k === key && this.#lost) {
          this.#lost = false;
          throw new Error('timeout');
        }
        return super.kvGet(k);
      }
    }
    const journal = await journalFor('run-a');
    const { report } = await runMigration({
      reader: new LocalSnapshot(snap),
      target: new LostCommit('memory', memory),
      targetDescription: 'memory',
      journal,
    });
    await journal.close();
    const failure = must(report.posts.failures.find((f) => f.id === 'bNoTitle7'));
    assert.match(failure.reason, /reading it back failed too.*outcome is unknown/);
    assert.match(failure.reason, /left as it is/);
    const t = new AdapterMigrationStore('memory', memory);
    assert.equal((must(await t.kvGet(key)) as PostRecord).state, 'live', 'the commit landed');
    assert.ok(await t.blobGet(key), 'and the blobs under it were kept');
    assert.ok(await t.blobGet('content/bNoTitle7.json'));
    // The next run reads the record: nothing left to do for that post.
    const next = await journalFor('run-b');
    const again = await runMigration({
      reader: new LocalSnapshot(snap),
      target: t,
      targetDescription: 'memory',
      journal: next,
    });
    await next.close();
    assert.equal(again.report.ok, true, formatReport(again.report));
    assert.ok(
      !(await readRunManifest(path.join(next.dir, 'written.jsonl'))).entries.some(
        (e) => e.unit === 'bNoTitle7',
      ),
    );
  });

  it('a replacement whose answer was lost stops the run and leaves the post publishing until a later run', async () => {
    const snap = await legacyBucketSnapshot();
    const memory = createMemoryStorage();
    const plain = new AdapterMigrationStore('memory', memory);
    const run = async (store: MigrationStore, runId: string) => {
      const journal = await journalFor(runId);
      const result = await runMigration({
        reader: new LocalSnapshot(snap),
        target: store,
        targetDescription: 'memory',
        journal,
      });
      await journal.close();
      return {
        ...result,
        manifest: await readRunManifest(path.join(journal.dir, 'written.jsonl')),
      };
    };
    await run(plain, 'run-one');
    const key = 'posts/bNoTitle7';
    await memory.blobs.put(key, 'replaced page', { contentType: 'text/html; charset=utf-8' });
    const live = await plain.kvGet('posts/bNoTitle7');
    // The PUT lands and its answer is lost.
    class LostAnswer extends AdapterMigrationStore {
      override async blobReplace(...args: Parameters<AdapterMigrationStore['blobReplace']>) {
        const version = await super.blobReplace(...args);
        if (args[0] === key) throw new Error('timeout');
        return version;
      }
    }
    const journal = await journalFor('run-two');
    await assert.rejects(
      runMigration({
        reader: new LocalSnapshot(snap),
        target: new LostAnswer('memory', memory),
        targetDescription: 'memory',
        journal,
      }),
      /outcome is unknown/,
    );
    await journal.close();
    const manifest = await readRunManifest(path.join(journal.dir, 'written.jsonl'));
    const record = must(await plain.kvGet('posts/bNoTitle7')) as PostRecord;
    assert.equal(record.state, 'publishing', 'never restored to the old live record');
    assert.notDeepEqual(record, live);
    // The journal says so: the replacement was uncertain from before it was sent.
    const page = must(manifest.entries.find((e) => e.store === 'blob' && e.key === key));
    assert.equal(page.status, 'ambiguous');
    const refused = await rollback(manifest, { target: plain });
    assert.ok(refused.refused.some((r) => r.key === key && r.store === 'blob'));
    assert.equal((must(await plain.kvGet('posts/bNoTitle7')) as PostRecord).state, 'publishing');
    // A later run reconciles it: every blob written again, the post committed.
    const third = await run(plain, 'run-three');
    assert.equal(third.report.ok, true, formatReport(third.report));
    const after = must(await plain.kvGet('posts/bNoTitle7')) as PostRecord;
    assert.equal(after.state, 'live');
    assert.ok(must(await plain.blobGet(key)).writeId?.startsWith('run-three:'));
  });

  it('a DELETE waits for nothing after its last lease check: a slow lock read past the lease stops it', async () => {
    const clock = testClock();
    let slow = false;
    class SlowLockRead extends AdapterMigrationStore {
      override async kvGet(key: string) {
        const value = await super.kvGet(key);
        if (slow && key === MIGRATION_LOCK_KEY) clock.advance(LOCK_LEASE_MS / 2 + 1);
        return value;
      }
    }
    const t = new SlowLockRead('memory', createMemoryStorage(clock.now));
    const lock = await MigrationLock.acquire(t, lockOptions(clock, 'run-a'));
    const version = must(await t.blobCreate('posts/aaaaaaaaa', new TextEncoder().encode('x'), {}));
    slow = true;
    // The lock read itself says the lock is fine; the lease ran out meanwhile.
    await assert.rejects(
      deleteVersionChecked(t, 'posts/aaaaaaaaa', version.versionId, lock),
      LockLost,
    );
    assert.ok(
      (await t.blobVersions('posts/aaaaaaaaa')).some((v) => v.versionId === version.versionId),
    );
    await lock.release().catch(() => undefined);
  });
});

describe('the undo of a failed post', () => {
  it('never deletes a replacement whose predecessor is unconfirmed: the post stays claimed for a later run', async () => {
    const snap = await legacyBucketSnapshot();
    const memory = createMemoryStorage();
    const first = await journalFor('run-one');
    await runMigration({
      reader: new LocalSnapshot(snap),
      target: new AdapterMigrationStore('memory', memory),
      targetDescription: 'memory',
      journal: first,
    });
    await first.close();
    // A repair is due: the page was replaced since.
    await memory.blobs.put('posts/bNoTitle7', 'replaced page', {
      contentType: 'text/html; charset=utf-8',
    });
    const content = 'content/bNoTitle7.json';
    const contentBefore = must(await memory.blobs.read(content)).versionId;
    class Unlucky extends AdapterMigrationStore {
      #contentWritten = false;
      override async blobReplace(...args: Parameters<AdapterMigrationStore['blobReplace']>) {
        const version = await super.blobReplace(...args);
        if (args[0] === content) {
          // The version it replaced disappears before the run lists versions.
          await memory.blobs.deleteVersion(content, must(contentBefore));
          this.#contentWritten = true;
        }
        return version;
      }
      override async blobGet(key: string) {
        // And the page changes right before its PUT: the post fails.
        if (key === 'posts/bNoTitle7' && this.#contentWritten) {
          this.#contentWritten = false;
          await memory.blobs.put(key, 'the app again', { contentType: 'text/html; charset=utf-8' });
        }
        return super.blobGet(key);
      }
    }
    const t = new Unlucky('memory', memory);
    const journal = await journalFor('run-two');
    const { report } = await runMigration({
      reader: new LocalSnapshot(snap),
      target: t,
      targetDescription: 'memory',
      journal,
    });
    await journal.close();
    const failure = must(report.posts.failures.find((f) => f.id === 'bNoTitle7'));
    assert.match(failure.reason, /not undone.*content\/bNoTitle7\.json.*left as it is/);
    const manifest = await readRunManifest(path.join(journal.dir, 'written.jsonl'));
    const ours = must(manifest.entries.find((e) => e.key === content && e.store === 'blob'));
    assert.equal(ours.predecessorUnconfirmed, true);
    assert.equal(ours.status, 'done', 'not reverted');
    assert.equal(must(await t.blobGet(content)).versionId, ours.versionId, 'our version stays');
    const record = must(await t.kvGet('posts/bNoTitle7')) as PostRecord;
    assert.equal(record.state, 'publishing');
    assert.equal(kvWriteId(record), must(manifest.entries[0]).writeId, 'claimed by this run');
  });
});

describe('folder targets and the dev server', () => {
  it('holds the folder lock while open: refuses a folder a live process holds, replaces a stale lock, and keeps a server from starting', async () => {
    const dir = await tempDir('stack');
    const pidFile = path.join(dir, SERVER_PID_FILE);
    // A live process (here, the one that started this test) holds the folder.
    const server = { pid: process.ppid, port: 3000, startedAt: 'now' };
    await writeFile(pidFile, JSON.stringify(server));
    await assert.rejects(
      openFolderStore(dir, { owner: 'run' }),
      (err: Error) =>
        err instanceof PreflightError && /in use by another process/.test(err.message),
    );
    assert.deepEqual(readServerPid(dir), server, 'and its lock is untouched');

    // The server was killed and left its lock behind.
    const gone = must(spawnSync(process.execPath, ['-e', '']).pid);
    await writeFile(pidFile, JSON.stringify({ ...server, pid: gone }));
    const warnings: string[] = [];
    const store = await openFolderStore(dir, { owner: 'run', log: (l) => void warnings.push(l) });
    assert.match(warnings.join('\n'), /stale/);
    assert.deepEqual(
      { pid: readServerPid(dir)?.pid, port: readServerPid(dir)?.port },
      { pid: process.pid, port: 0 },
      'the folder is ours while the store is open',
    );
    // A server trying to start now is refused.
    await assert.rejects(claimServerPid(dir, 3000, { pid: process.ppid }), DataDirInUseError);
    await store.close();
    assert.equal(readServerPid(dir), null, 'released on close');
  });

  it('migrate exits 2 before writing anything while the dev server runs', async () => {
    const snap = await legacyBucketSnapshot();
    const dir = await tempDir('stack');
    await writeFile(
      path.join(dir, SERVER_PID_FILE),
      JSON.stringify({ pid: process.ppid, port: 3000, startedAt: 'now' }),
    );
    const errors: string[] = [];
    const real = console.error;
    console.error = (line: unknown) => void errors.push(String(line));
    let code: number;
    try {
      code = await migrateCli(
        [
          '--snapshot',
          snap,
          '--target',
          `folder:${dir}`,
          ...backupFlags,
          '--report-dir',
          path.join(await tempDir('run'), 'r'),
        ],
        { ...(await testLedgerDeps()), log: () => undefined, lockSettleMs: 0 },
      );
    } finally {
      console.error = real;
    }
    assert.equal(code, 2);
    assert.match(errors.join('\n'), /in use by another process.*Nothing was written/s);
  });
});

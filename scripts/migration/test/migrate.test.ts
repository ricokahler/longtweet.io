import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, it } from 'vitest';
import type { KvTransactOp, KvTransactResult, Storage } from '../../../src/server/adapters/types';
import { getPostContent, publishPost } from '../../../src/server/posts/store';
import {
  MIGRATION_LOCK_CACHE_MS,
  MIGRATION_LOCK_KEY,
  MIGRATION_LOCK_TOKEN_KEY,
} from '../../../src/server/maintenance';
import type { PostRecord, UserRecord } from '../../../src/shared/types';
import { parseDocument, findAll, attr, type Node } from '../legacy/html';
import {
  AdapterMigrationStore,
  kvWriteId as kvWriteIdOf,
  openFolderStore,
  withoutMarker,
  type BlobWriteOptions,
  type KvWriteOptions,
  type MigrationStore,
} from '../load/store';
import { createFsStorage, createMemoryStorage } from '../../../src/server/adapters';
import { JournalError, LockLost, RunJournal, type JournalEntry } from '../load/journal';
import { LOCK_SETTLE_MS, LOCK_LEASE_MS, LockHeldError, MigrationLock } from '../load/lock';
import { rollback } from '../load/rollback';
import { readRunManifest } from '../load/run-manifest';
import { runMigration, formatReport } from '../run';
import { LocalSnapshot, publishSnapshot } from '../snapshot/store';
import { must } from '../util/common';
import { gzipStable, legacyPostHtml } from './fixtures/legacy-template';
import { REAL_PAGES, SYNTHETIC_POSTS } from './fixtures/synthetic-posts';
import { addObjects, legacyBucketSnapshot, tempDir } from './helpers';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SITE_INFO = { siteUrl: 'https://longtweet.io', siteName: 'Long Tweet' };

/** The memory store, counting the migration's writes, with hooks to play the app. */
/** The app's memory storage, remembering which KV keys exist. */
function trackedMemory() {
  const inner = createMemoryStorage();
  const kvKeys = new Set<string>();
  const adds = new Set(['set', 'setIfAbsent', 'setIfVersion', 'setIfValue']);
  const removes = new Set(['delete', 'deleteIfValue', 'take']);
  // Every method is forwarded to the real store; writes also update kvKeys.
  const kv = new Proxy(inner.kv, {
    get(target, prop) {
      const member: unknown = Reflect.get(target, prop, target);
      if (typeof member !== 'function' || typeof prop !== 'string') return member;
      return async (...args: unknown[]) => {
        const result: unknown = await (member as (...a: unknown[]) => unknown).apply(target, args);
        if (prop === 'transact') {
          if ((result as KvTransactResult).ok) {
            for (const op of args[0] as KvTransactOp[]) {
              if ('put' in op) kvKeys.add(op.put);
              else kvKeys.delete(op.delete);
            }
          }
          return result;
        }
        const key = String(args[0]);
        if (adds.has(prop) && result !== false) kvKeys.add(key);
        if (removes.has(prop) && result !== false) kvKeys.delete(key);
        return result;
      };
    },
  });
  return { storage: { kv, blobs: inner.blobs } as Storage, kvKeys, blobs: inner.blobs };
}

class TestStore extends AdapterMigrationStore {
  readonly counts = { writes: 0, deletes: 0 };
  readonly #tracked: ReturnType<typeof trackedMemory>;
  constructor(
    readonly hooks: {
      beforeWrite?: (key: string, store: 'kv' | 'blob') => Promise<void>;
      failWrite?: (key: string) => boolean;
      /** Throw after a blob create has landed (a timeout on the response). */
      throwAfterBlobCreate?: (key: string) => boolean;
      /** Answer "condition failed" after a blob create has landed (an SDK retry that got 412). */
      conditionFailedAfterBlobCreate?: (key: string) => boolean;
      /** Answer blob creates without a version id (an unversioned bucket). */
      dropVersionId?: boolean;
      /** Refuse version deletes: the process died, it cannot clean up any more. */
      failDelete?: () => boolean;
    } = {},
    tracked = trackedMemory(),
  ) {
    super('memory', tracked.storage);
    this.#tracked = tracked;
  }
  async #before(key: string, store: 'kv' | 'blob') {
    await this.hooks.beforeWrite?.(key, store);
    if (this.hooks.failWrite?.(key)) throw new Error('the store is down');
  }
  #count<T>(ok: T, kind: 'writes' | 'deletes'): T {
    if (ok) this.counts[kind]++;
    return ok;
  }
  override async kvCreate(key: string, value: unknown, options?: KvWriteOptions) {
    await this.#before(key, 'kv');
    return this.#count(await super.kvCreate(key, value, options), 'writes');
  }
  override async kvReplace(
    key: string,
    expected: unknown,
    value: unknown,
    options?: KvWriteOptions,
  ) {
    await this.#before(key, 'kv');
    return this.#count(await super.kvReplace(key, expected, value, options), 'writes');
  }
  override async kvDeleteIf(
    key: string,
    expected: unknown,
    options?: Pick<KvWriteOptions, 'fence'>,
  ) {
    return this.#count(await super.kvDeleteIf(key, expected, options), 'deletes');
  }
  override async blobCreate(key: string, body: Uint8Array, options: BlobWriteOptions) {
    await this.#before(key, 'blob');
    const version = this.#count(await super.blobCreate(key, body, options), 'writes');
    if (this.hooks.throwAfterBlobCreate?.(key)) throw new Error('timeout after the write landed');
    if (this.hooks.conditionFailedAfterBlobCreate?.(key)) return null;
    return version && this.hooks.dropVersionId ? { versionId: '' } : version;
  }
  override async blobReplace(
    key: string,
    etag: string,
    body: Uint8Array,
    options: BlobWriteOptions,
  ) {
    await this.#before(key, 'blob');
    return this.#count(await super.blobReplace(key, etag, body, options), 'writes');
  }
  override async blobDeleteVersion(key: string, versionId: string) {
    if (this.hooks.failDelete?.()) throw new Error('the run is gone');
    await super.blobDeleteVersion(key, versionId);
    this.counts.deletes++;
  }
  get kvKeys() {
    return new Set(this.#tracked.kvKeys);
  }
  get blobKeys() {
    return new Set(this.#tracked.blobs.keys());
  }
}

function countingStorage(hooks: ConstructorParameters<typeof TestStore>[0] = {}) {
  return new TestStore(hooks);
}

type Counting = TestStore;

let runs = 0;

/** A new journal; every run gets its own id, as real runs do. */
async function newJournal(): Promise<RunJournal> {
  const dir = path.join(await tempDir('run'), 'run');
  return RunJournal.create(dir, {
    runId: `run-test-${++runs}`,
    startedAt: new Date().toISOString(),
    snapshot: { location: 'test' },
    target: 'memory',
    targetSpec: { kind: 'folder', dir: 'memory' },
  });
}

async function migrate(
  snapshotDir: string,
  t: Counting,
  extra: { dryRun?: boolean; batchSize?: number; journal?: RunJournal } = {},
) {
  const journal = extra.dryRun ? null : (extra.journal ?? (await newJournal()));
  try {
    const result = await runMigration({
      reader: new LocalSnapshot(snapshotDir),
      target: t,
      targetDescription: 'memory',
      journal,
      ...(extra.batchSize ? { batchSize: extra.batchSize } : {}),
    });
    return { ...result, journalDir: journal?.dir ?? '' };
  } finally {
    await journal?.close();
  }
}

/** A store whose version deletes fail: the run died and cannot clean up after itself. */
function cannotDeleteVersions(store: MigrationStore): MigrationStore {
  return new Proxy(store, {
    get(target, prop) {
      if (prop === 'blobDeleteVersion') return () => Promise.reject(new Error('the run is gone'));
      const member: unknown = Reflect.get(target, prop, target);
      return typeof member === 'function'
        ? (member as (...a: unknown[]) => unknown).bind(target)
        : member;
    },
  });
}

/** Makes the journal fail, and stay failed, from the first call where `when` is true (like a full disk). */
type IntentEntry = Parameters<RunJournal['intent']>[0];

function breakJournal(
  journal: RunJournal,
  when: (call: 'intent' | 'outcome', store?: 'kv' | 'blob', entry?: IntentEntry) => boolean,
) {
  let broken = false;
  const intents = new Map<number, IntentEntry>();
  const fail = () => Promise.reject(new JournalError('run journal write failed: disk full'));
  const intent = journal.intent.bind(journal);
  const outcome = journal.outcome.bind(journal);
  const backup = journal.backup.bind(journal);
  journal.intent = async (entry) => {
    if (broken || (broken = when('intent', entry.store, entry))) return fail();
    const written = await intent(entry);
    intents.set(written.seq, entry);
    return written;
  };
  journal.outcome = (seq, status, reason) =>
    broken || (broken = when('outcome', intents.get(seq)?.store, intents.get(seq)))
      ? fail()
      : outcome(seq, status, reason);
  journal.backup = (bytes) => (broken ? fail() : backup(bytes));
}

/** The <html> element of a page. */
const htmlElement = (page: string) =>
  must(findAll(parseDocument(page), (el) => el.tagName === 'html')[0]);

const manifestOf = (journalDir: string) => readRunManifest(path.join(journalDir, 'written.jsonl'));

const ALL_POSTS = [...SYNTHETIC_POSTS.map((p) => p.id), ...REAL_PAGES.map((p) => p.key)].sort();
const decode = (b: Uint8Array | null) => new TextDecoder().decode(must(b));

/** Every key and value in the target, for before/after comparisons. */
async function dump(t: Counting) {
  const out: Record<string, string> = {};
  for (const k of [...t.kvKeys].sort()) {
    out[`kv:${k}`] = JSON.stringify(withoutMarker(await t.storage.kv.get(k)));
  }
  for (const k of [...t.blobKeys].sort()) out[`blob:${k}`] = decode(await t.storage.blobs.get(k));
  return out;
}

function onePost(id: string, over: Partial<Parameters<typeof legacyPostHtml>[0]> = {}) {
  return {
    key: id,
    bytes: gzipStable(
      legacyPostHtml({
        id,
        user: '9100000000000000077',
        handle: 'fixture_extra',
        title: 'Extra post',
        text: 'An extra synthetic post that is long enough for language detection to work.',
        createdDate: '2021-01-01T00:00:00.000Z',
        ...over,
      }),
    ),
  };
}

describe('migration end to end on the fixture bucket', () => {
  it('rebuilds every post at its URL and every check passes', async () => {
    const snap = await legacyBucketSnapshot();
    const t = countingStorage();
    const { report } = await migrate(snap, t);
    assert.equal(report.ok, true, formatReport(report));
    assert.equal(report.posts.in, ALL_POSTS.length);
    assert.equal(report.posts.written, ALL_POSTS.length);
    assert.equal(report.pages.verified, ALL_POSTS.length);
    assert.deepEqual(report.textFidelity.mismatches, []);
    assert.equal(report.dates.earliest, '2020-07-15T05:16:50.753Z');
    assert.equal(report.dates.latest, '2025-05-05T05:05:05.000Z');
    assert.deepEqual(report.copies, [['3hiz8afxa', 'qpJncGe8b']]);

    for (const id of ALL_POSTS) {
      const page = decode(await t.storage.blobs.get(`posts/${id}`));
      const doc = parseDocument(page) as unknown as Node;
      const robots = findAll(doc, (el) => el.tagName === 'meta' && attr(el, 'name') === 'robots');
      assert.equal(robots.length, 1, `${id} has one robots meta`);
      assert.equal(attr(must(robots[0]), 'content'), 'noindex, nofollow');
      const record = must(await t.storage.kv.get<PostRecord>(`posts/${id}`));
      assert.equal(record.source, 'legacy-2020');
      assert.equal(record.langSource, 'detected');
      assert.equal(record.provider, 'x');
      assert.equal(record.uiLocale, 'en');
      assert.ok(await t.storage.kv.get(`user-posts/${record.authorId}/${id}`), `${id} is indexed`);
      const content = must(await getPostContent(t.storage.blobs, id));
      assert.ok(content.bodyHtml && content.markdown, `${id} has HTML and Markdown`);
    }
  });

  it('maps posts, users and languages to the new model', async () => {
    const snap = await legacyBucketSnapshot();
    const t = countingStorage();
    await migrate(snap, t);

    for (const s of SYNTHETIC_POSTS) {
      const record = must(await t.storage.kv.get<PostRecord>(`posts/${s.id}`));
      assert.equal(record.authorId, `x-${s.user}`);
      assert.equal(
        record.authorHandle,
        s.handle,
        'the byline keeps the handle the post was written under',
      );
      assert.equal(record.title, s.title);
      assert.equal(record.createdAt, s.createdDate);
      assert.equal(record.lang, s.expectLang, `${s.id} language`);
    }

    // Handle from the newest post; createdAt from the first.
    const ana = must(await t.storage.kv.get<UserRecord>('users/x-9100000000000000001'));
    assert.deepEqual(withoutMarker(ana), {
      id: 'x-9100000000000000001',
      provider: 'x',
      providerId: '9100000000000000001',
      handle: 'ana_renamed',
      createdAt: '2020-08-01T10:00:00.000Z',
    });
    assert.deepEqual(withoutMarker(await t.storage.kv.get('handles/x:ana_renamed')), {
      userId: 'x-9100000000000000001',
    });
    assert.equal(await t.storage.kv.get('handles/x:synthetic_ana'), null);
    assert.deepEqual(await t.storage.kv.list('user-posts/x-9100000000000000001/'), [
      'user-posts/x-9100000000000000001/aXk9Tt1Lq',
      'user-posts/x-9100000000000000001/bNoTitle7',
      'user-posts/x-9100000000000000001/hRenamed1',
    ]);
    // A recycled handle goes to whoever used it last.
    assert.deepEqual(withoutMarker(await t.storage.kv.get('handles/x:dupe_handle')), {
      userId: 'x-9100000000000000009',
    });
    assert.ok(await t.storage.kv.get('users/x-9100000000000000008'));

    const rico = must(await t.storage.kv.get<UserRecord>('users/x-987520772'));
    assert.equal(rico.handle, 'ricokahler');
    const arabic = htmlElement(decode(await t.storage.blobs.get('posts/cArabic3x')));
    assert.deepEqual([attr(arabic, 'lang'), attr(arabic, 'dir')], ['ar', 'rtl']);
  });

  it('keeps images: legacy site images inline, served from legacy/; external ones as links', async () => {
    const snap = await legacyBucketSnapshot();
    const t = countingStorage();
    const { report } = await migrate(snap, t);

    const rico = must(await getPostContent(t.storage.blobs, 'qpJncGe8b'));
    for (const name of ['load-test-result.png', 'longtweet-network-tab.png', 'lighthouse-vs.jpg']) {
      assert.ok(must(rico.bodyHtml).includes(`<img src="/${name}"`), `${name} stays inline`);
      const file = must(await t.storage.blobs.get(`legacy/${name}`));
      assert.ok(file[0] === 0x89 || file[0] === 0xff, `${name} stored decoded, not gzipped`);
    }
    assert.ok(must(rico.bodyHtml).includes('loading="lazy"'));

    const sink = must(must(await getPostContent(t.storage.blobs, 'aXk9Tt1Lq')).bodyHtml);
    assert.ok(
      sink.includes(
        '<a class="img" href="https://images.example.com/cat.png" rel="noopener nofollow ugc">a remote cat</a>',
      ),
    );
    assert.ok(
      sink.includes(
        '<a class="img" href="http://images.example.com/no-alt.png" rel="noopener nofollow ugc">http://images.example.com/no-alt.png</a>',
      ),
    );
    assert.ok(!sink.includes('images.example.com/cat.png"' + ' alt'), 'no remote <img> left');
    assert.ok(sink.includes('<img src="data:image/png;base64,'), 'data images stay inline');
    assert.deepEqual(report.externalImages, [
      {
        id: 'aXk9Tt1Lq',
        srcs: ['https://images.example.com/cat.png', 'http://images.example.com/no-alt.png'],
      },
    ]);
    assert.deepEqual(report.files.missingFromSnapshot, []);
  });

  it('is idempotent: a second run writes nothing and journals nothing', async () => {
    const snap = await legacyBucketSnapshot();
    const t = countingStorage();
    await migrate(snap, t);
    const before = t.counts.writes;
    const { report, journalDir } = await migrate(snap, t);
    assert.equal(t.counts.writes, before, 'no writes on the second run');
    assert.deepEqual((await manifestOf(journalDir)).entries, []);
    assert.equal(report.posts.written, 0);
    assert.equal(report.posts.skipped, ALL_POSTS.length);
    assert.equal(report.pages.verified, ALL_POSTS.length, 'skipped posts are still read back');
    assert.equal(report.ok, true, formatReport(report));
  });

  it('processes posts in small batches with the same result', async () => {
    const snap = await legacyBucketSnapshot();
    const a = countingStorage();
    const b = countingStorage();
    await migrate(snap, a);
    const { report } = await migrate(snap, b, { batchSize: 3 });
    assert.equal(report.ok, true, formatReport(report));
    assert.deepEqual(await dump(b), await dump(a));
  });

  it('rolling back run A never deletes what run B wrote, even with the same content', async () => {
    const snap = await legacyBucketSnapshot();
    const t = countingStorage();
    const runA = await migrate(snap, t);
    // The record disappears (deleted by hand), and run B writes it again, identical.
    await t.storage.kv.delete('posts/bNoTitle7');
    const runB = await migrate(snap, t);
    assert.equal(runB.report.posts.written, 1);
    const index = 'user-posts/x-9100000000000000001/bNoTitle7';
    const indexWriter = kvWriteIdOf(await t.kvGet(index));
    assert.ok(
      indexWriter?.startsWith(`${(await manifestOf(runA.journalDir)).header.runId}:`),
      'run B left the unchanged index entry as run A wrote it',
    );
    const result = await rollback(await manifestOf(runA.journalDir), { target: t });
    // The record is run B's now, and every key of a post follows its record:
    // the index entry too, although it still carries run A's write id.
    assert.deepEqual(result.notThisRun.map((r) => `${r.store}:${r.key}`).sort(), [
      'blob:content/bNoTitle7.json',
      'blob:posts/bNoTitle7',
      'kv:posts/bNoTitle7',
      `kv:${index}`,
    ]);
    assert.ok(await t.storage.kv.get('posts/bNoTitle7'), "run B's write survives");
    assert.ok(await t.storage.kv.get(index), 'and so does the index entry the author lists it by');
    assert.ok(await t.blobGet('posts/bNoTitle7'), 'and the page of the post it claimed');
    assert.ok(await t.blobGet('content/bNoTitle7.json'));
    // The author keeps their user record and handle: their post is still there.
    assert.deepEqual(result.stillUsed.map((r) => r.key).sort(), [
      'handles/x:ana_renamed',
      'users/x-9100000000000000001',
    ]);
    assert.ok(await t.storage.kv.get('users/x-9100000000000000001'));
  });

  it("an intent whose write never happened cannot make rollback delete a later run's value", async () => {
    const snap = await legacyBucketSnapshot();
    let down = true;
    const t = countingStorage({ failWrite: (key) => down && key === 'posts/oEmoji123' });
    const runA = await migrate(snap, t);
    const manifestA = await manifestOf(runA.journalDir);
    const intent = must(manifestA.entries.find((e) => e.key === 'posts/oEmoji123'));
    assert.equal(intent.status, 'ambiguous');
    down = false;
    await migrate(snap, t);
    // The intent has no outcome: rollback of run A refuses the post outright.
    const result = await rollback(manifestA, { target: t });
    assert.ok(result.refused.some((r) => r.key === 'posts/oEmoji123'));
    assert.ok(await t.storage.kv.get('posts/oEmoji123'), "the later run's record is kept");
  });

  it("--include-changed never recreates a deleted key and never touches someone else's write", async () => {
    const snap = await legacyBucketSnapshot();
    const t = countingStorage();
    await migrate(snap, t);
    const current = withoutMarker(await t.storage.kv.get('posts/bNoTitle7')) as PostRecord;
    await t.storage.kv.set('posts/bNoTitle7', { ...current, excerpt: 'older excerpt' });
    const repair = await migrate(snap, t);
    // After the run, the app deletes the post, and overwrites another one.
    await t.storage.kv.delete('posts/bNoTitle7');
    await t.storage.kv.set('user-posts/x-9100000000000000001/bNoTitle7', {
      createdAt: 'by the app',
    });
    const result = await rollback(await manifestOf(repair.journalDir), {
      target: t,
      includeChanged: true,
    });
    assert.deepEqual(result.alreadyGone, [{ store: 'kv', key: 'posts/bNoTitle7' }]);
    assert.equal(await t.storage.kv.get('posts/bNoTitle7'), null, 'stays deleted');
    assert.deepEqual(await t.storage.kv.get('user-posts/x-9100000000000000001/bNoTitle7'), {
      createdAt: 'by the app',
    });
  });

  it('rolling back a repair run restores the version it replaced', async () => {
    const snap = await legacyBucketSnapshot();
    const t = countingStorage();
    await migrate(snap, t);
    // An earlier run, made with an older transform, left a different record.
    const older = {
      ...(withoutMarker(await t.storage.kv.get('posts/bNoTitle7')) as PostRecord),
      excerpt: 'older excerpt',
    };
    await t.storage.kv.set('posts/bNoTitle7', older);
    const page = must(await t.blobGet('posts/bNoTitle7')).versionId;
    const repair = await migrate(snap, t);
    assert.equal(repair.report.posts.written, 1);
    const manifest = await manifestOf(repair.journalDir);
    // A run that writes a post writes every blob of it, as its own version.
    assert.deepEqual(
      manifest.entries.map((e) => `${e.store}:${e.key}`),
      [
        'kv:posts/bNoTitle7',
        'blob:content/bNoTitle7.json',
        'blob:posts/bNoTitle7',
        'kv:posts/bNoTitle7',
      ],
    );
    await rollback(manifest, { target: t });
    assert.deepEqual(await t.storage.kv.get('posts/bNoTitle7'), older);
    assert.equal(
      must(await t.blobGet('posts/bNoTitle7')).versionId,
      page,
      'the page is the earlier version again',
    );
  });

  it('dry run writes nothing and prints the plan', async () => {
    const snap = await legacyBucketSnapshot();
    const t = countingStorage();
    const { report, posts } = await migrate(snap, t, { dryRun: true });
    assert.equal(t.counts.writes, 0);
    assert.equal(t.kvKeys.size + t.blobKeys.size, 0);
    assert.equal(report.posts.written, ALL_POSTS.length, 'the plan counts what would be written');
    assert.equal(report.ok, true, formatReport(report));
    assert.match(formatReport(report), /dry run, target unchanged/);
    assert.ok(posts.every((p) => p.status === 'written'));
  });

  it('the CLI leaves the target directory untouched when the ledger is unconfigured', async () => {
    const snap = await legacyBucketSnapshot();
    const cwd = await tempDir('cli');
    const run = promisify(execFile);
    const cli = path.join(repoRoot, 'scripts/migration/cli/migrate.ts');
    const env: NodeJS.ProcessEnv = { ...process.env, INIT_CWD: cwd };
    delete env.MIGRATION_CLUSTER_ARN;
    delete env.MIGRATION_SECRET_ARN;
    await assert.rejects(
      run(
        process.execPath,
        ['--import', 'tsx', cli, '--snapshot', snap, '--target', 'folder:stack', '--dry-run'],
        { cwd: repoRoot, env },
      ),
      (err: { code?: number; stderr?: string }) =>
        err.code === 2 && /Migration ledger unavailable/.test(err.stderr ?? ''),
    );
    assert.deepEqual(await readdir(cwd), [], 'no target folder, no data/migration, no report');
    await assert.rejects(
      run(
        process.execPath,
        [
          '--import',
          'tsx',
          cli,
          '--snapshot',
          snap,
          '--target',
          'folder:stack',
          '--dry-run',
          '--report-dir',
          'r',
        ],
        { cwd: repoRoot, env },
      ),
      (err: { code?: number }) => err.code === 64,
    );
    assert.deepEqual(await readdir(cwd), []);
  }, 60_000);

  it('the count check fails the run when a page is missing from the snapshot', async () => {
    const snap = await legacyBucketSnapshot();
    const manifest = await new LocalSnapshot(snap).readManifest();
    const victim = must(manifest.keys.find((k) => k.key === 'bNoTitle7'));
    await rm(path.join(snap, victim.file));
    const { report } = await migrate(snap, countingStorage());
    assert.equal(report.ok, false);
    assert.equal(
      must(report.checks.find((c) => c.name === 'every snapshot object was read')).ok,
      false,
    );
    assert.deepEqual(report.snapshot.unreadable, [
      { key: 'bNoTitle7', file: victim.file, reason: 'file missing from snapshot' },
    ]);
  });

  it('fails the run on any malformed post, always', async () => {
    const snap = await legacyBucketSnapshot();
    await addObjects(snap, [
      { key: 'brokenGz1', bytes: gzipStable('<html>').subarray(0, 12) },
      { key: 'notApost1', bytes: Buffer.from('<html><body><p>hello</p></body></html>') },
    ]);
    const { report } = await migrate(snap, countingStorage());
    assert.equal(report.ok, false);
    assert.equal(report.posts.in, ALL_POSTS.length + 2);
    assert.equal(
      report.posts.written + report.posts.skipped + report.posts.failed,
      report.posts.in,
    );
    assert.deepEqual(
      report.posts.failures.map((f) => f.id),
      ['brokenGz1', 'notApost1'],
    );
    assert.deepEqual(report.missingPosts, ['brokenGz1', 'notApost1']);
  });

  it('fails a post whose URL the new router would not serve as that post', async () => {
    const snap = await legacyBucketSnapshot();
    await addObjects(snap, [onePost('privacy'), onePost('abc12')]);
    const t = countingStorage();
    const { report } = await migrate(snap, t);
    assert.deepEqual(report.unroutedPosts, ['abc12', 'privacy']);
    assert.ok(
      report.posts.failures.some((f) => f.id === 'privacy' && /routes to app/.test(f.reason)),
    );
    assert.equal(await t.storage.kv.get('posts/privacy'), null);
    assert.equal(report.ok, false);
  });

  it('fails a post whose inline image the new stack does not serve', async () => {
    const snap = await legacyBucketSnapshot();
    await addObjects(snap, [
      onePost('imgPost01', {
        text: 'A picture follows, which the new routing does not list.\n\n![pic](/not-listed.png)',
      }),
      { key: 'not-listed.png', bytes: Buffer.from('89504e470d0a1a0a', 'hex') },
    ]);
    const t = countingStorage();
    const { report } = await migrate(snap, t);
    assert.deepEqual(report.unservedImages, [{ id: 'imgPost01', paths: ['/not-listed.png'] }]);
    assert.deepEqual(report.files.referencedButNotServed, [
      { path: '/not-listed.png', posts: ['imgPost01'] },
    ]);
    assert.equal(await t.storage.kv.get('posts/imgPost01'), null);
    assert.equal(report.ok, false);
  });

  it('the text check blocks a post whose rebuilt page would lose words', async () => {
    const snap = await legacyBucketSnapshot();
    // A tampered page: markdown-it never emits <textarea>, and the strict
    // allowlist drops it with its text, so the words would change.
    const post = onePost('tamper001');
    const html = legacyPostHtml({
      id: 'tamper001',
      user: '9100000000000000077',
      handle: 'fixture_extra',
      title: 'Tampered',
      text: 'Visible words.',
      createdDate: '2021-01-01T00:00:00.000Z',
    }).replace('<p>Visible words.</p>', '<p>Visible words.</p><textarea>hidden words</textarea>');
    await addObjects(snap, [{ key: post.key, bytes: gzipStable(html) }]);
    const t = countingStorage();
    const { report } = await migrate(snap, t);
    assert.deepEqual(
      report.textFidelity.mismatches.map((m) => m.id),
      ['tamper001'],
    );
    assert.equal(await t.storage.kv.get('posts/tamper001'), null, 'never written');
    assert.equal(report.ok, false);
  });

  it('never adds a title the old page did not show', async () => {
    const snap = await legacyBucketSnapshot();
    const html = legacyPostHtml({
      id: 'noH1title',
      user: '9100000000000000077',
      handle: 'fixture_extra',
      title: '',
      text: 'An untitled post long enough for language detection to settle on English.',
      createdDate: '2021-01-01T00:00:00.000Z',
    }).replace(
      '<title>longtweet by @fixture_extra</title>',
      '<title>A title only in the head</title>',
    );
    await addObjects(snap, [{ key: 'noH1title', bytes: gzipStable(html) }]);
    const t = countingStorage();
    const { report } = await migrate(snap, t);
    assert.equal(report.ok, true, formatReport(report));
    assert.equal(must(await t.storage.kv.get<PostRecord>('posts/noH1title')).title, '');
    const page = decode(await t.storage.blobs.get('posts/noH1title'));
    assert.ok(!page.includes('<h1>'), 'no heading on the rebuilt page');
    assert.ok(
      report.warnings.some(
        (w) => w.id === 'noH1title' && w.warnings.some((x) => x.startsWith('title-only-in-head')),
      ),
    );
  });

  it('renders Hebrew and short Arabic right to left', async () => {
    const snap = await legacyBucketSnapshot();
    await addObjects(snap, [
      onePost('hebrew001', { title: '', text: 'שלום עולם, זהו פוסט בעברית.' }),
      onePost('shortAr01', { title: '', text: 'مرحبا' }),
    ]);
    const t = countingStorage();
    const { report } = await migrate(snap, t);
    assert.equal(report.ok, true, formatReport(report));
    assert.equal(must(await t.storage.kv.get<PostRecord>('posts/hebrew001')).lang, 'und-Hebr');
    assert.equal(must(await t.storage.kv.get<PostRecord>('posts/shortAr01')).lang, 'und-Arab');
    for (const id of ['hebrew001', 'shortAr01']) {
      assert.equal(
        attr(htmlElement(decode(await t.storage.blobs.get(`posts/${id}`))), 'dir'),
        'rtl',
        `${id} is rtl`,
      );
    }
  });

  it('never overwrites a post or user it did not write', async () => {
    const snap = await legacyBucketSnapshot();
    const t = countingStorage();
    const newPost = { id: 'bNoTitle7', authorId: 'local-1', title: 'mine' };
    await t.storage.kv.set('posts/bNoTitle7', newPost);
    const signedIn: UserRecord = {
      id: 'x-9100000000000000002',
      provider: 'x',
      providerId: '9100000000000000002',
      handle: 'ara_new_handle',
      createdAt: '2026-12-01T00:00:00.000Z',
    };
    await t.storage.kv.set('users/x-9100000000000000002', signedIn);
    const { report } = await migrate(snap, t);
    assert.deepEqual(await t.storage.kv.get('posts/bNoTitle7'), newPost);
    assert.equal(await t.storage.blobs.get('posts/bNoTitle7'), null);
    assert.ok(report.posts.failures.some((f) => f.id === 'bNoTitle7'));
    assert.deepEqual(await t.storage.kv.get('users/x-9100000000000000002'), signedIn);
    assert.ok(report.authors.notes.some((n) => n.user === 'x-9100000000000000002'));
    assert.equal(report.ok, false);
  });

  it('a concurrent write by the app is never overwritten, and the half-written post is undone', async () => {
    const snap = await legacyBucketSnapshot();
    const appPage = new TextEncoder().encode('<!doctype html><p>written by the app</p>');
    const app: { storage?: Storage } = {};
    const t = countingStorage({
      beforeWrite: async (key) => {
        // The moment the migration claims the record, the app publishes a page there.
        if (key === 'posts/oEmoji123' && app.storage) {
          await app.storage.blobs.put('posts/oEmoji123', appPage);
        }
      },
    });
    app.storage = t.storage;
    const { report, journalDir } = await migrate(snap, t);
    const failure = must(report.posts.failures.find((f) => f.id === 'oEmoji123'));
    assert.match(failure.reason, /changed while migrating/);
    assert.deepEqual(
      await t.storage.blobs.get('posts/oEmoji123'),
      appPage,
      "the app's page is intact",
    );
    assert.equal(
      await t.storage.kv.get('posts/oEmoji123'),
      null,
      'the record the migration wrote was undone',
    );
    const entries = (await manifestOf(journalDir)).entries.filter((e) => e.unit === 'oEmoji123');
    // The page was read again right before its PUT: the change was seen
    // before anything was sent.
    assert.deepEqual(
      entries.map((e) => `${e.key}:${e.status}`),
      [
        'posts/oEmoji123:reverted',
        'user-posts/x-9100000000000000012/oEmoji123:reverted',
        'content/oEmoji123.json:reverted',
      ],
    );
    assert.equal(report.ok, false);
  });

  it('stops writing at once when the journal fails, and every write it made is journaled', async () => {
    const snap = await legacyBucketSnapshot();
    const t = countingStorage();
    const journal = await newJournal();
    let intents = 0;
    breakJournal(journal, (call) => call === 'intent' && ++intents === 6);
    await assert.rejects(migrate(snap, t, { journal }), JournalError);
    const entries = (await manifestOf(journal.dir)).entries;
    assert.equal(entries.length, 5, 'nothing was journaled after the failure');
    assert.ok(
      t.counts.writes > 0 && t.counts.writes <= entries.length,
      'no write without an intent',
    );
  });

  it('rollback refuses a post with a write whose outcome was never journaled, and undoes the rest', async () => {
    const snap = await legacyBucketSnapshot();
    const t = countingStorage();
    const journal = await newJournal();
    // The first KV write lands, and its outcome is lost.
    breakJournal(journal, (call, store) => call === 'outcome' && store === 'kv');
    await assert.rejects(migrate(snap, t, { journal }), JournalError);
    const manifest = await manifestOf(journal.dir);
    const ambiguous = manifest.entries.filter((e) => e.status === 'ambiguous');
    assert.ok(ambiguous.length >= 1, 'the write happened but its outcome was lost');
    assert.ok(ambiguous.every((e) => e.store === 'kv'));
    const result = await rollback(manifest, { target: t });
    const deleted = result.deleted.map((r) => r.key);
    for (const e of ambiguous) {
      if (e.unitKind === 'post') {
        // A post with a write of unknown outcome: refused as a whole.
        assert.ok(
          result.refused.some((r) => r.key === e.key),
          `${e.key} refused`,
        );
        assert.ok(await t.kvGet(e.key), `${e.key} kept`);
      } else {
        // A user's record carries its write id: found and undone.
        assert.ok(deleted.includes(e.key), `${e.key} found and undone`);
      }
    }
    // Besides the refused posts, only the append-only legacy files stay.
    const refusedKeys = new Set(result.refused.map((r) => r.key));
    assert.ok([...t.kvKeys].every((k) => refusedKeys.has(k)));
    assert.ok([...t.blobKeys].every((k) => k.startsWith('legacy/') || refusedKeys.has(k)));
  });

  it('a post whose commit landed keeps its blobs, even if the commit could not be journaled', async () => {
    const snap = await legacyBucketSnapshot();
    const t = countingStorage();
    const journal = await newJournal();
    const isCommit = (entry?: IntentEntry) =>
      entry?.store === 'kv' && entry.previous?.writeId?.startsWith(`${journal.runId}:`) === true;
    breakJournal(journal, (call, _store, entry) => call === 'outcome' && isCommit(entry));
    await assert.rejects(migrate(snap, t, { journal }), JournalError);
    const manifest = await manifestOf(journal.dir);
    const commit = must(manifest.entries.find((e) => isCommit(e)));
    assert.equal(commit.status, 'ambiguous');
    const record = must(await t.kvGet(commit.key)) as PostRecord;
    assert.equal(record.state, 'live', 'the commit landed');
    for (const e of manifest.entries.filter((x) => x.unit === commit.unit && x.store === 'blob')) {
      assert.equal(
        must(await t.blobGet(e.key)).versionId,
        e.versionId,
        `${e.key}: the committed version stays`,
      );
    }
  });

  it('a run that stops before committing a post deletes the blob versions it wrote', async () => {
    const snap = await legacyBucketSnapshot();
    const t = countingStorage();
    const journal = await newJournal();
    // A post's first blob lands, and its outcome is lost: the run stops (its
    // lock, if it had one, is still good).
    breakJournal(
      journal,
      (call, store, entry) => call === 'outcome' && store === 'blob' && entry?.unitKind === 'post',
    );
    await assert.rejects(migrate(snap, t, { journal }), JournalError);
    const manifest = await manifestOf(journal.dir);
    const lost = manifest.entries.filter((e) => e.status === 'ambiguous' && e.store === 'blob');
    assert.ok(lost.length >= 1);
    // Posts are written a few at a time: every blob version of each post
    // that was not committed is gone again.
    for (const unit of new Set(lost.map((e) => e.unit))) {
      for (const e of manifest.entries.filter((x) => x.unit === unit && x.store === 'blob')) {
        const versions = await t.blobVersions(e.key);
        assert.ok(!versions.some((v) => v.writeId === e.writeId), `${e.key}: deleted`);
      }
      assert.equal((must(await t.kvGet(`posts/${unit}`)) as PostRecord).state, 'publishing');
    }
    // Their writes have no outcome in the journal: rollback refuses those
    // posts whole, and undoes the rest of the run.
    const result = await rollback(manifest, { target: t });
    for (const e of lost) assert.ok(result.refused.some((r) => r.key === e.key));
    for (const unit of new Set(lost.map((e) => e.unit))) {
      assert.ok(await t.kvGet(`posts/${unit}`), `posts/${unit} is kept`);
    }
    assert.ok(
      [...t.blobKeys].every((k) => k.startsWith('legacy/')),
      'only legacy files are left as blobs',
    );
  });

  it('flags migrated posts that a newer snapshot no longer has, and deletes nothing', async () => {
    const snap = await legacyBucketSnapshot();
    const t = countingStorage();
    await migrate(snap, t);
    const manifest = await new LocalSnapshot(snap).readManifest();
    manifest.keys = manifest.keys.filter((k) => k.key !== 'oEmoji123');
    manifest.objectCount = manifest.keys.length;
    await publishSnapshot(new LocalSnapshot(snap), manifest);
    const { report } = await migrate(snap, t);
    assert.deepEqual(report.stalePosts, ['oEmoji123']);
    assert.equal(report.ok, false);
    assert.equal(t.counts.deletes, 0);
    assert.ok(await t.storage.blobs.get('posts/oEmoji123'), 'still served until someone decides');
  });

  it('rollback undoes exactly what the run wrote and keeps everything else', async () => {
    const snap = await legacyBucketSnapshot();
    const t = countingStorage();
    await t.storage.kv.set('users/local-someone', { id: 'local-someone' });
    await t.storage.blobs.put('app/index.html', '<!doctype html>');
    const { journalDir } = await migrate(snap, t);
    const manifest = await manifestOf(journalDir);
    const written = new Set(manifest.entries.map((e) => `${e.store}:${e.key}`));

    // After the run: the app replaces one record outright, and edits another
    // in a way that keeps the migration's field.
    await t.storage.kv.set('posts/qpJncGe8b', { edited: true });
    const kept = (await t.storage.kv.get('posts/3hiz8afxa')) as Record<string, unknown>;
    await t.storage.kv.set('posts/3hiz8afxa', { ...kept, title: 'edited' });

    const names = (refs: { store: string; key: string }[]) =>
      refs.map((r) => `${r.store}:${r.key}`).sort();
    const rico = 'x-987520772';
    const handle = must(
      manifest.entries.find((e) => e.unit === rico && e.key.startsWith('handles/')),
    ).key;
    const result = await rollback(manifest, { target: t });
    // Every key of a post follows its record: the app's post keeps its page,
    // content and index entry, and so does the edited one.
    assert.deepEqual(names(result.notThisRun), [
      'blob:content/qpJncGe8b.json',
      'blob:posts/qpJncGe8b',
      'kv:posts/qpJncGe8b',
      `kv:user-posts/${rico}/qpJncGe8b`,
    ]);
    assert.deepEqual(names(result.changedSinceRun), [
      'blob:content/3hiz8afxa.json',
      'blob:posts/3hiz8afxa',
      'kv:posts/3hiz8afxa',
      `kv:user-posts/${rico}/3hiz8afxa`,
    ]);
    // Their author keeps the user record and handle.
    assert.deepEqual(names(result.stillUsed), [`kv:${handle}`, `kv:users/${rico}`]);
    // Legacy site files are append-only: never deleted.
    const legacy = manifest.entries.filter((e) => e.unitKind === 'file').map((e) => e.key);
    assert.ok(legacy.length > 0);
    assert.deepEqual(result.appendOnly.map((r) => r.key).sort(), [...legacy].sort());
    assert.equal(result.deleted.length, written.size - 10 - legacy.length);
    for (const ref of result.deleted) assert.ok(written.has(`${ref.store}:${ref.key}`));
    assert.deepEqual([...t.kvKeys].sort(), [
      handle,
      'posts/3hiz8afxa',
      'posts/qpJncGe8b',
      `user-posts/${rico}/3hiz8afxa`,
      `user-posts/${rico}/qpJncGe8b`,
      'users/local-someone',
      `users/${rico}`,
    ]);
    assert.deepEqual([...t.blobKeys].sort(), [
      'app/index.html',
      'content/3hiz8afxa.json',
      'content/qpJncGe8b.json',
      ...legacy.sort(),
      'posts/3hiz8afxa',
      'posts/qpJncGe8b',
    ]);

    // --include-changed takes the edited post too, but never the app's own.
    const again = await rollback(manifest, { target: t, includeChanged: true });
    assert.deepEqual(names(again.deleted), [
      'blob:content/3hiz8afxa.json',
      'blob:posts/3hiz8afxa',
      'kv:posts/3hiz8afxa',
      `kv:user-posts/${rico}/3hiz8afxa`,
    ]);
    // The app's post at qpJncGe8b still lists under the author: they stay.
    assert.deepEqual(names(again.stillUsed), [`kv:${handle}`, `kv:users/${rico}`]);
    assert.deepEqual([...t.kvKeys].sort(), [
      handle,
      'posts/qpJncGe8b',
      `user-posts/${rico}/qpJncGe8b`,
      'users/local-someone',
      `users/${rico}`,
    ]);
    assert.deepEqual([...t.blobKeys].sort(), [
      'app/index.html',
      'content/qpJncGe8b.json',
      ...legacy.sort(),
      'posts/qpJncGe8b',
    ]);
  });

  it('rollback deletes only its own blob version: an identical later write by the app survives', async () => {
    const snap = await legacyBucketSnapshot();
    const t = countingStorage();
    const { journalDir } = await migrate(snap, t);
    const ours = must(await t.blobGet('posts/bNoTitle7'));
    // The app writes the very same bytes again: a new version of its own.
    await t.storage.blobs.put('posts/bNoTitle7', ours.body, {
      contentType: 'text/html; charset=utf-8',
    });
    const theirs = must(await t.blobGet('posts/bNoTitle7'));
    assert.notEqual(theirs.versionId, ours.versionId);
    const result = await rollback(await manifestOf(journalDir), { target: t });
    assert.ok(result.notThisRun.some((r) => r.key === 'posts/bNoTitle7'));
    const after = must(await t.blobGet('posts/bNoTitle7'));
    assert.equal(after.versionId, theirs.versionId, "the app's version is still current");
  });

  it('an interrupted blob replacement is uncertain: rollback refuses its post, and the next run reconciles it', async () => {
    const snap = await legacyBucketSnapshot();
    const t = countingStorage();
    await migrate(snap, t);
    // An older page from an earlier run is current; the next run replaces it.
    const before = must(await t.blobGet('posts/bNoTitle7'));
    const record = must(await t.kvGet('posts/bNoTitle7')) as Record<string, unknown>;
    await t.storage.blobs.put('posts/bNoTitle7', new TextEncoder().encode('<!doctype html>older'), {
      contentType: 'text/html; charset=utf-8',
    });
    const older = must(await t.blobGet('posts/bNoTitle7'));
    assert.ok(record);
    // The record is claimed, the replacement is written, and then the run
    // dies before it can journal the outcome or clean up.
    const journal = await newJournal();
    breakJournal(
      journal,
      (call, store, entry) =>
        call === 'outcome' && store === 'blob' && entry?.key === 'posts/bNoTitle7',
    );
    t.hooks.failDelete = () => true;
    await assert.rejects(migrate(snap, t, { journal }), JournalError);
    t.hooks.failDelete = undefined;
    const manifest = await manifestOf(journal.dir);
    assert.deepEqual(
      manifest.entries.map((e) => `${e.store}:${e.key}:${e.status}`),
      [
        'kv:posts/bNoTitle7:done',
        'blob:content/bNoTitle7.json:done',
        'blob:posts/bNoTitle7:ambiguous',
      ],
      'the record is claimed before the blobs are written',
    );
    assert.equal(
      (must(await t.kvGet('posts/bNoTitle7')) as PostRecord).state,
      'publishing',
      'the claim was never committed',
    );
    assert.notEqual(
      must(await t.blobGet('posts/bNoTitle7')).versionId,
      older.versionId,
      'the replacement happened',
    );
    // Journaled as uncertain before it was sent, and never confirmed.
    assert.equal(must(manifest.entries.at(-1)).predecessorUnconfirmed, true);
    const replaced = must(await t.blobGet('posts/bNoTitle7')).versionId;
    const result = await rollback(manifest, { target: t });
    assert.ok(result.refused.some((r) => r.store === 'blob' && r.key === 'posts/bNoTitle7'));
    assert.equal(must(await t.blobGet('posts/bNoTitle7')).versionId, replaced, 'nothing changed');
    assert.notEqual(older.versionId, before.versionId);
    // The next run writes the post again and commits it.
    const next = await migrate(snap, t);
    assert.equal(next.report.ok, true, formatReport(next.report));
    assert.equal((must(await t.kvGet('posts/bNoTitle7')) as PostRecord).state, 'live');
    assert.deepEqual(must(await t.blobGet('posts/bNoTitle7')).body, before.body);
  });

  it('an If-Match overwrite of identical bytes cannot destroy the other writer: rollback refuses the post', async () => {
    const snap = await legacyBucketSnapshot();
    const key = 'posts/bNoTitle7';
    const older = new TextEncoder().encode('<!doctype html>older page');
    const app: { storage?: Storage; version?: string; armed: boolean } = { armed: false };
    const t = countingStorage({
      beforeWrite: async (k, store) => {
        // Between the migration's read and its If-Match write, the app writes
        // the very same bytes again: same ETag, a new version of its own.
        if (app.armed && store === 'blob' && k === key && app.storage) {
          await app.storage.blobs.put(key, older, { contentType: 'text/html; charset=utf-8' });
          app.version = must(await app.storage.blobs.read(key)).versionId;
        }
      },
    });
    app.storage = t.storage;
    await migrate(snap, t);
    await t.storage.blobs.put(key, older, { contentType: 'text/html; charset=utf-8' });
    const first = must(await t.blobGet(key));
    app.armed = true;
    const run = await migrate(snap, t);
    assert.equal(run.report.posts.written, 1, 'the ETag matched, so the replacement went through');
    assert.ok(app.version && app.version !== first.versionId);
    const replaced = must(await t.blobGet(key));
    assert.notEqual(replaced.versionId, app.version);
    // The version below ours is the app's, not the one read before the PUT:
    // journaled as such, and rollback refuses the whole post.
    const manifest = await manifestOf(run.journalDir);
    const page = must(manifest.entries.find((e) => e.store === 'blob' && e.key === key));
    assert.equal(page.previous?.versionId, first.versionId);
    assert.equal(page.predecessorUnconfirmed, true);
    const result = await rollback(manifest, { target: t });
    assert.ok(result.refused.some((r) => r.store === 'blob' && r.key === key));
    assert.ok(result.refused.some((r) => r.store === 'kv' && r.key === key));
    assert.equal(must(await t.blobGet(key)).versionId, replaced.versionId, 'nothing was changed');
    assert.ok((await t.blobVersions(key)).some((v) => v.versionId === app.version));
  });

  it('compensation deletes exactly the version it wrote, never an identical one by someone else', async () => {
    const snap = await legacyBucketSnapshot();
    const app: { storage?: Storage; contentVersion?: string } = {};
    const appPage = new TextEncoder().encode('<!doctype html><p>written by the app</p>');
    const t = countingStorage({
      beforeWrite: async (k, store) => {
        if (store !== 'blob' || k !== 'posts/oEmoji123' || !app.storage) return;
        // Just before the migration writes the page (its last step): the app
        // rewrites the content blob with identical bytes, and takes the page.
        const ours = must(await app.storage.blobs.read('content/oEmoji123.json'));
        await app.storage.blobs.put('content/oEmoji123.json', ours.body, {
          contentType: 'application/json; charset=utf-8',
        });
        app.contentVersion = must(await app.storage.blobs.read('content/oEmoji123.json')).versionId;
        await app.storage.blobs.put('posts/oEmoji123', appPage);
      },
    });
    app.storage = t.storage;
    const { report } = await migrate(snap, t);
    assert.ok(report.posts.failures.some((f) => f.id === 'oEmoji123'));
    const content = must(await t.blobGet('content/oEmoji123.json'));
    assert.equal(
      content.versionId,
      app.contentVersion,
      "the app's identical content blob survives",
    );
    assert.deepEqual(must(await t.blobGet('posts/oEmoji123')).body, appPage);
    assert.equal(
      await t.kvGet('posts/oEmoji123'),
      null,
      'the record the migration wrote was undone',
    );
  });

  it('a write that threw but landed is found by its write id and counted as applied', async () => {
    const snap = await legacyBucketSnapshot();
    const t = countingStorage({ throwAfterBlobCreate: (key) => key === 'posts/oEmoji123' });
    const { report, journalDir } = await migrate(snap, t);
    assert.equal(report.ok, true, formatReport(report));
    const entries = (await manifestOf(journalDir)).entries.filter((e) => e.unit === 'oEmoji123');
    assert.deepEqual(
      entries.map((e) => e.status),
      ['done', 'done', 'done', 'done', 'done'],
    );
    const page = must(entries.find((e) => e.store === 'blob' && e.key === 'posts/oEmoji123'));
    assert.equal(page.versionId, must(await t.blobGet('posts/oEmoji123')).versionId);
  });

  it('a 412 after a write that landed (an SDK retry) is journaled as applied, and rollback undoes it', async () => {
    const snap = await legacyBucketSnapshot();
    const t = countingStorage({
      conditionFailedAfterBlobCreate: (key) => key === 'content/oEmoji123.json',
    });
    const { report, journalDir } = await migrate(snap, t);
    assert.equal(report.ok, true, formatReport(report));
    const manifest = await manifestOf(journalDir);
    const entry = must(manifest.entries.find((e) => e.key === 'content/oEmoji123.json'));
    assert.equal(entry.status, 'done', 'not journaled as not-applied');
    assert.equal(entry.versionId, must(await t.blobGet('content/oEmoji123.json')).versionId);
    await rollback(manifest, { target: t });
    assert.equal(await t.blobGet('content/oEmoji123.json'), null);
    assert.equal(t.kvKeys.size, 0, 'nothing of the run is left');
    assert.ok(
      [...t.blobKeys].every((k) => k.startsWith('legacy/')),
      'but the append-only files',
    );
  });

  it('rollback refuses a post whose blob write has no outcome, even when its version is hidden under a later write', async () => {
    const snap = await legacyBucketSnapshot();
    const t = countingStorage();
    const journal = await newJournal();
    // The run dies right after a post's first blob landed; the outcome is
    // lost, and it cannot clean up.
    breakJournal(
      journal,
      (call, store, entry) => call === 'outcome' && store === 'blob' && entry?.unitKind === 'post',
    );
    t.hooks.failDelete = () => true;
    await assert.rejects(migrate(snap, t, { journal }), JournalError);
    t.hooks.failDelete = undefined;
    const manifest = await manifestOf(journal.dir);
    const ambiguous = must(
      manifest.entries.find((e) => e.status === 'ambiguous' && e.store === 'blob'),
    );
    assert.equal(ambiguous.versionId, undefined);
    const ours = must(await t.blobGet(ambiguous.key));
    // Someone writes over it afterwards.
    await t.storage.blobs.put(ambiguous.key, 'written later by someone else');
    const theirs = must(await t.blobGet(ambiguous.key));

    const result = await rollback(manifest, { target: t });
    assert.ok(result.refused.some((r) => r.key === ambiguous.key));
    assert.ok(result.refused.some((r) => r.key === `posts/${ambiguous.unit}` && r.store === 'kv'));
    const versions = await t.blobVersions(ambiguous.key);
    assert.deepEqual(
      versions.map((v) => v.versionId),
      [theirs.versionId, ours.versionId],
      'nothing was deleted, and theirs is still current',
    );
  });

  it('rollback refuses to delete a replacement whose earlier version has expired', async () => {
    const snap = await legacyBucketSnapshot();
    const key = 'posts/bNoTitle7';
    const t = countingStorage();
    await migrate(snap, t);
    await t.storage.blobs.put(key, 'older page', { contentType: 'text/html; charset=utf-8' });
    const repair = await migrate(snap, t);
    const ours = must(await t.blobGet(key));
    // Thirty days later: every older version of the page has expired.
    for (const v of await t.blobVersions(key)) {
      if (v.versionId !== ours.versionId) await t.storage.blobs.deleteVersion(key, v.versionId);
    }
    const record = await t.kvGet('posts/bNoTitle7');
    const result = await rollback(await manifestOf(repair.journalDir), { target: t });
    // The whole post is refused: its record and content too.
    assert.deepEqual(result.refused.map((r) => `${r.store}:${r.key}`).sort(), [
      'blob:content/bNoTitle7.json',
      'blob:posts/bNoTitle7',
      'kv:posts/bNoTitle7',
    ]);
    assert.match(must(result.refused[0]).reason, /no longer exists/);
    assert.equal(must(await t.blobGet(key)).versionId, ours.versionId, 'the only copy is kept');
    assert.deepEqual(await t.kvGet('posts/bNoTitle7'), record, 'and the record with it');
    assert.equal(result.restored.length + result.deleted.length, 0, 'nothing of the post changed');
  });

  it('leaves a post deleted on the new stack deleted, and says so', async () => {
    const snap = await legacyBucketSnapshot();
    // The tombstones the app leaves at posts/{id}: a post its author deleted,
    // and an id account deletion withdrew or reserved.
    for (const tombstone of [{ deleted: true }, { deleted: true, reservedBy: 'b2f1c0de' }]) {
      const t = countingStorage();
      await t.storage.kv.set('posts/oEmoji123', tombstone);
      const { report } = await migrate(snap, t);
      assert.equal(report.ok, true, formatReport(report));
      assert.deepEqual(report.posts.deleted, ['oEmoji123']);
      assert.equal(report.posts.written, ALL_POSTS.length - 1);
      assert.deepEqual(await t.storage.kv.get('posts/oEmoji123'), tombstone);
      assert.equal(await t.blobGet('posts/oEmoji123'), null);
      assert.equal(await t.blobGet('content/oEmoji123.json'), null);
    }
  });

  it('folder target: an interrupted replacement is refused by rollback and reconciled by the next run', async () => {
    const snap = await legacyBucketSnapshot();
    const dir = await tempDir('stack');
    const app = createFsStorage(dir); // the app's own view of the same folder
    const key = 'posts/bNoTitle7';
    const run = async (
      journal?: RunJournal,
      opts: { canCleanUp: boolean } = { canCleanUp: true },
    ) => {
      const store = await openFolderStore(dir, { owner: 'test run' });
      const j = journal ?? (await newJournal());
      try {
        return await runMigration({
          reader: new LocalSnapshot(snap),
          target: opts.canCleanUp ? store : cannotDeleteVersions(store),
          targetDescription: 'folder',
          journal: j,
        });
      } finally {
        await j.close();
        await store.close();
      }
    };
    const first = await run();
    assert.equal(first.report.ok, true, formatReport(first.report));
    const rebuilt = decode(must(await app.blobs.read(key)).body);
    await app.blobs.put(key, 'older page', { contentType: 'text/html; charset=utf-8' });
    const older = must(await app.blobs.read(key));

    // The replacement is written, then the run dies before journaling its
    // outcome, or cleaning up.
    const journal = await newJournal();
    breakJournal(
      journal,
      (call, store, entry) => call === 'outcome' && store === 'blob' && entry?.key === key,
    );
    await assert.rejects(run(journal, { canCleanUp: false }), JournalError);
    const replaced = must(await app.blobs.read(key));
    assert.notEqual(replaced.versionId, older.versionId);

    const store = await openFolderStore(dir, { owner: 'rollback' });
    let result;
    try {
      result = await rollback(await manifestOf(journal.dir), { target: store });
    } finally {
      await store.close();
    }
    assert.ok(
      result.refused.some((r) => r.store === 'blob' && r.key === key),
      'uncertain: refused',
    );
    assert.equal(must(await app.blobs.read(key)).versionId, replaced.versionId, 'nothing changed');
    // The next run writes the post again and commits it.
    const next = await run();
    assert.equal(next.report.ok, true, formatReport(next.report));
    assert.equal(must(await app.kv.get<PostRecord>('posts/bNoTitle7')).state, 'live');
    assert.equal(decode(must(await app.blobs.read(key)).body), rebuilt);
    // And the first run's other pages are untouched.
    assert.ok(await app.blobs.read('posts/qpJncGe8b'));
  });

  it('stops the run when a blob write returns no version id', async () => {
    const snap = await legacyBucketSnapshot();
    const t = countingStorage({ dropVersionId: true });
    await assert.rejects(migrate(snap, t), /names no single version/);
    assert.equal(t.kvKeys.size, 0, 'nothing else was written');
  });

  it('checks ownership and writes in one step: a post the app creates meanwhile is never touched', async () => {
    const snap = await legacyBucketSnapshot();
    const appRecord = { id: 'oEmoji123', authorId: 'local-1', title: 'the app was first' };
    const app: { storage?: Storage } = {};
    const t = countingStorage({
      beforeWrite: async (key) => {
        // Between the migration's read (absent) and its create, the app publishes this id.
        if (key === 'posts/oEmoji123' && app.storage && !(await app.storage.kv.get(key))) {
          await app.storage.kv.set(key, appRecord);
        }
      },
    });
    app.storage = t.storage;
    const { report } = await migrate(snap, t);
    assert.deepEqual(await t.storage.kv.get('posts/oEmoji123'), appRecord);
    assert.equal(await t.storage.blobs.get('posts/oEmoji123'), null);
    assert.match(
      must(report.posts.failures.find((f) => f.id === 'oEmoji123')).reason,
      /changed while migrating/,
    );
  });

  it('the post record is the claim: the app cannot publish over an id the migration holds', async () => {
    const snap = await legacyBucketSnapshot();
    const appTried: { created?: boolean } = {};
    const app: { storage?: Storage } = {};
    const theirs: PostRecord = {
      id: 'oEmoji123',
      authorId: 'local-1',
      authorHandle: 'someone',
      provider: 'local',
      title: 'Mine',
      lang: 'en',
      uiLocale: 'en',
      createdAt: '2026-12-01T00:00:00.000Z',
      excerpt: 'Mine',
    };
    const t = countingStorage({
      beforeWrite: async (key, store) => {
        // The migration has claimed the record and is about to write the first
        // blob: the app's own publish path tries the same id right now.
        if (store === 'blob' && key === 'content/oEmoji123.json' && app.storage) {
          const r = await publishPost(app.storage, SITE_INFO, theirs, { markdown: 'Mine' });
          appTried.created = r.created;
        }
      },
    });
    app.storage = t.storage;
    const { report, journalDir } = await migrate(snap, t);
    assert.equal(appTried.created, false, 'publishPost found the id taken and wrote nothing');
    assert.equal(report.ok, true, formatReport(report));
    const record = must(await t.kvGet('posts/oEmoji123')) as PostRecord;
    assert.equal(record.source, 'legacy-2020');
    // Every blob of the post is a version this run wrote.
    const entries = (await manifestOf(journalDir)).entries.filter((e) => e.unit === 'oEmoji123');
    assert.deepEqual(
      entries.map((e) => `${e.store}:${e.key}`),
      [
        'kv:posts/oEmoji123',
        'kv:user-posts/x-9100000000000000012/oEmoji123',
        'blob:content/oEmoji123.json',
        'blob:posts/oEmoji123',
        'kv:posts/oEmoji123',
      ],
      'the record is claimed first and committed last',
    );
    for (const e of entries.filter((x) => x.store === 'blob')) {
      const versions = await t.blobVersions(e.key);
      assert.deepEqual(
        versions.map((v) => v.versionId),
        [e.versionId],
      );
    }
    // And afterwards too.
    const later = await publishPost(t.storage, SITE_INFO, theirs, { markdown: 'Mine' });
    assert.equal(later.created, false);
  });

  it('the post record is the claim: the migration writes no blob for an id the app holds', async () => {
    const snap = await legacyBucketSnapshot();
    const t = countingStorage();
    const theirs: PostRecord = {
      id: 'oEmoji123',
      authorId: 'local-1',
      authorHandle: 'someone',
      provider: 'local',
      title: 'Mine',
      lang: 'en',
      uiLocale: 'en',
      createdAt: '2026-12-01T00:00:00.000Z',
      excerpt: 'Mine',
    };
    assert.equal(
      (await publishPost(t.storage, SITE_INFO, theirs, { markdown: 'Mine' })).created,
      true,
    );
    const before = {
      page: must(await t.blobGet('posts/oEmoji123')).versionId,
      content: must(await t.blobGet('content/oEmoji123.json')).versionId,
    };
    const { report, journalDir } = await migrate(snap, t);
    assert.ok(report.posts.failures.some((f) => f.id === 'oEmoji123'));
    assert.deepEqual(
      (await manifestOf(journalDir)).entries.filter((e) => e.unit === 'oEmoji123'),
      [],
      'nothing was even attempted for that id',
    );
    assert.deepEqual(
      (await t.blobVersions('posts/oEmoji123')).map((v) => v.versionId),
      [before.page],
    );
    assert.deepEqual(
      (await t.blobVersions('content/oEmoji123.json')).map((v) => v.versionId),
      [before.content],
    );
  });

  it('a repair run claims the record again before it replaces a blob', async () => {
    const snap = await legacyBucketSnapshot();
    const t = countingStorage();
    const first = await migrate(snap, t);
    await t.storage.blobs.put('posts/bNoTitle7', 'older page', {
      contentType: 'text/html; charset=utf-8',
    });
    const repair = await migrate(snap, t);
    const firstRun = (await manifestOf(first.journalDir)).header.runId;
    const manifest = await manifestOf(repair.journalDir);
    assert.deepEqual(
      manifest.entries.map((e) => `${e.store}:${e.key}`),
      [
        'kv:posts/bNoTitle7',
        'blob:content/bNoTitle7.json',
        'blob:posts/bNoTitle7',
        'kv:posts/bNoTitle7',
      ],
      'claim, every blob written again as its own, commit',
    );
    const [claim, , page, commit] = manifest.entries as [
      JournalEntry,
      JournalEntry,
      JournalEntry,
      JournalEntry,
    ];
    assert.equal(
      claim.previous?.writeId?.startsWith(`${firstRun}:`),
      true,
      "it replaced the first run's record",
    );
    assert.equal(commit.previous?.writeId, claim.writeId, 'the commit replaced the claim');
    assert.ok(page.previous?.versionId, 'the page it replaced is journaled');
    assert.equal(page.predecessorVersionId, page.previous?.versionId);
    const record = (await t.kvGet('posts/bNoTitle7')) as PostRecord & {
      _migration?: { writeId: string };
    };
    assert.equal(record._migration?.writeId, commit.writeId);
    assert.equal(record.state, 'live');
    // Rolling the repair back gives the record its earlier value again.
    const result = await rollback(manifest, { target: t });
    assert.deepEqual(
      result.restored.map((r) => `${r.store}:${r.key}`).sort(),
      ['blob:content/bNoTitle7.json', 'blob:posts/bNoTitle7', 'kv:posts/bNoTitle7'],
      'each key is reported once',
    );
    const restored = (await t.kvGet('posts/bNoTitle7')) as { _migration?: { writeId: string } };
    assert.equal(restored._migration?.writeId, claim.previous?.writeId);
    assert.equal(decode(must(await t.blobGet('posts/bNoTitle7')).body), 'older page');
  });

  it('holds the migration lock: a second run is refused, and a run past half its lease stops itself', async () => {
    const snap = await legacyBucketSnapshot();
    const t = countingStorage();
    let now = Date.parse('2026-12-01T00:00:00Z');
    let mono = 0;
    const advance = (ms: number) => {
      now += ms;
      mono += ms;
    };
    const lock = await MigrationLock.acquire(t, {
      runId: 'run-a',
      owner: 'migration',
      now: () => now,
      monotonic: () => mono,
      settleMs: 0,
      heartbeatMs: 3_600_000,
    });
    assert.deepEqual(must(await t.kvGet(MIGRATION_LOCK_KEY)), {
      token: 1,
      runId: 'run-a',
      owner: 'migration',
      takenAt: '2026-12-01T00:00:00.000Z',
      leaseMs: LOCK_LEASE_MS,
    });
    await assert.rejects(
      MigrationLock.acquire(t, { runId: 'run-b', owner: 'migration', now: () => now, settleMs: 0 }),
      (err: Error) => err instanceof LockHeldError && /run-a, token 1/.test(err.message),
    );
    // A heartbeat renews the lease.
    advance(LOCK_LEASE_MS / 2 - 1_000);
    await lock.refresh();
    advance(LOCK_LEASE_MS / 2 - 1_000);
    lock.assertHeld();
    // Half the lease without one: the run stops itself, long before the lock expires.
    advance(2_000);
    assert.throws(() => lock.assertHeld(), LockLost);
    assert.ok(await t.kvGet(MIGRATION_LOCK_KEY), 'the lock itself has not expired yet');
    const writesBefore = t.counts.writes;
    const journal = await newJournal();
    await assert.rejects(
      runMigration({
        reader: new LocalSnapshot(snap),
        target: t,
        targetDescription: 'memory',
        journal,
        lock,
      }),
      /more than half the 600 s lease/,
    );
    await journal.close();
    assert.equal(t.counts.writes, writesBefore, 'the run wrote nothing once it stopped itself');
    assert.deepEqual([...t.kvKeys].sort(), [MIGRATION_LOCK_KEY, MIGRATION_LOCK_TOKEN_KEY]);
    assert.equal(t.blobKeys.size, 0);
    await lock.release();
    // The next lock takes the next token.
    const next = await MigrationLock.acquire(t, { runId: 'run-c', owner: 'rollback', settleMs: 0 });
    assert.equal(next.token, 2);
    await next.release();
  });

  it('a run stops itself by whichever clock moved more: the monotonic one, or the wall clock', async () => {
    for (const moved of ['monotonic', 'wall'] as const) {
      const t = countingStorage();
      const clock = { now: Date.parse('2026-12-01T00:00:00Z'), mono: 0 };
      const lock = await MigrationLock.acquire(t, {
        runId: 'run-a',
        owner: 'migration',
        now: () => clock.now,
        monotonic: () => clock.mono,
        settleMs: 0,
        heartbeatMs: 3_600_000,
      });
      // The wall clock is set back while the run works, or the machine sleeps
      // (the monotonic clock stands still meanwhile).
      if (moved === 'monotonic') clock.mono += LOCK_LEASE_MS / 2 + 1;
      else clock.now += LOCK_LEASE_MS / 2 + 1;
      assert.throws(() => lock.assertHeld(), LockLost, moved);
      await lock.release();
    }
  });

  it('releases the lock only if it is still its own', async () => {
    const t = countingStorage();
    const lock = await MigrationLock.acquire(t, {
      runId: 'run-a',
      owner: 'migration',
      settleMs: 0,
    });
    await lock.release();
    assert.equal(await t.kvGet(MIGRATION_LOCK_KEY), null);
    const other = await MigrationLock.acquire(t, {
      runId: 'run-b',
      owner: 'rollback',
      settleMs: 0,
    });
    await lock.release();
    assert.ok(await t.kvGet(MIGRATION_LOCK_KEY), "another holder's lock is left alone");
    await other.release();
  });

  it('waits for the app to see the lock before the first write', async () => {
    const t = countingStorage();
    const slept: number[] = [];
    const lock = await MigrationLock.acquire(t, {
      runId: 'run-a',
      owner: 'migration',
      sleep: (ms) => {
        slept.push(ms);
        return Promise.resolve();
      },
    });
    assert.deepEqual(slept, [LOCK_SETTLE_MS]);
    assert.ok(LOCK_SETTLE_MS > MIGRATION_LOCK_CACHE_MS, 'longer than one cache window of the app');
    await lock.release();
  });

  it('a folder target is locked while a migration or rollback writes to it', async () => {
    const dir = await tempDir('folder');
    const first = await openFolderStore(dir, { owner: 'run A' });
    await assert.rejects(openFolderStore(dir, { owner: 'run B' }), /lock/);
    await first.close();
    const second = await openFolderStore(dir, { owner: 'run B' });
    await second.close();
    const empty = await tempDir('folder');
    const readOnly = await openFolderStore(empty, { owner: 'dry run', readOnly: true });
    await assert.rejects(readOnly.kvCreate('posts/x', {}), /read-only/);
    await readOnly.close();
    assert.deepEqual(await readdir(empty), [], 'a read-only open leaves nothing behind');
  });

  it('rollback dry run changes nothing', async () => {
    const snap = await legacyBucketSnapshot();
    const t = countingStorage();
    const { journalDir } = await migrate(snap, t);
    const before = await dump(t);
    const manifest = await manifestOf(journalDir);
    const result = await rollback(manifest, { target: t, dryRun: true });
    assert.equal(t.counts.deletes, 0);
    assert.deepEqual(await dump(t), before);
    const keys = new Set(
      manifest.entries.filter((e) => e.unitKind !== 'file').map((e) => `${e.store}:${e.key}`),
    );
    assert.equal(result.deleted.length, keys.size, 'every key the run created, once');
    // And it says exactly what the real rollback then does.
    assert.deepEqual(await rollback(manifest, { target: t }), result);
    assert.equal(t.kvKeys.size, 0);
    assert.deepEqual([...t.blobKeys].sort(), result.appendOnly.map((r) => r.key).sort());
  });
});

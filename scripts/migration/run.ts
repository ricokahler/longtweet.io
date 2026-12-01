// One migration run, in four steps:
//
//   1. Scan: read and classify every snapshot object, keeping only compact
//      facts about each post (no article bodies in memory).
//   2. Legacy site files that posts embed: copy from the snapshot.
//   3. Posts, in bounded batches: re-read, rebuild, check, write, read back.
//   4. Users and handles, then reconcile the target with the snapshot.
//
// Every count is checked at the end; any failed, missing or unreachable post
// fails the run.

import type { SiteInfo } from '../../src/server/posts/store';
import { routeRequest } from '../../src/shared/routing';
import { parseDocument } from './legacy/html';
import { type ObjectKind } from './legacy/parse';
import { readEntry, scanSnapshot, type UnreadableObject } from './legacy/scan';
import { isRunBlob } from './load/blob-proof';
import { StopRun, type WriteJournal } from './load/journal';
import { isUncertain, unitKey, type MigrationLedger, type SourcePost } from './load/ledger';
import type { RunLock } from './load/lock';
import {
  applyUnits,
  fileUnit,
  hashOp,
  userUnit,
  type LoadContext,
  type Unit,
  type UnitOutcome,
} from './load/load';
import { confirmedPosts, reconcilePending } from './load/resume';
import { kvContentHash, kvWriteId, runIdOfWrite, type MigrationStore } from './load/store';
import type { SnapshotEntry } from './snapshot/layout';
import type { SnapshotReader } from './snapshot/store';
import {
  contentKey,
  LEGACY_FILES,
  LEGACY_SOURCE,
  legacyFileKey,
  pageKey,
  postRecordKey,
} from './target/model';
import { classifyImage, linksAndImages } from './transform/content';
import {
  buildUsers,
  hasNoindex,
  transformPost,
  type AuthorFacts,
  type HandleConflict,
  type PostChecks,
} from './transform/transform';
import { decodeStoredBytes, sha256, type Logger } from './util/common';

export const DEFAULT_SITE: SiteInfo = { siteUrl: 'https://longtweet.io', siteName: 'Long Tweet' };

const IMAGE_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
};

export interface RunOptions {
  reader: SnapshotReader;
  target: MigrationStore;
  targetDescription: string;
  /** Required for a real run; null or absent means a dry run. */
  journal: WriteJournal | null;
  ledger?: {
    db: MigrationLedger;
    runId: string;
    snapshotHash: string;
    fence: number;
    resume?: boolean;
  };
  /** The migration lock the run holds: checked before every write, and every KV write is fenced on it. */
  lock?: RunLock;
  site?: SiteInfo;
  concurrency?: number;
  /** Posts rebuilt and written per batch; bounds memory. */
  batchSize?: number;
  log?: Logger;
}

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

/** Compact per-post facts kept for the whole run. */
interface PostMeta extends AuthorFacts {
  entry: SnapshotEntry;
  title: string | null;
  copyHash: string;
  sitePaths: string[];
}

export interface PostResult {
  id: string;
  status: UnitOutcome['status'];
  reason?: string;
  authorId?: string;
  createdAt?: string;
  checks?: PostChecks;
  externalImages: string[];
  /** Non-dry runs: record and page read back from the target and matching. */
  verified: boolean;
}

export interface MigrationReport {
  dryRun: boolean;
  startedAt: string;
  finishedAt: string;
  target: string;
  snapshot: {
    location: string;
    takenAt: string;
    manifestObjectCount: number;
    manifestKeys: number;
    manifestSha256: string;
    unreadable: UnreadableObject[];
  };
  objects: {
    read: number;
    byKind: Partial<Record<ObjectKind, number>>;
    notPosts: { key: string; kind: ObjectKind; reason?: string }[];
  };
  posts: {
    in: number;
    written: number;
    skipped: number;
    /** Deleted by their authors on the new stack; never recreated. */
    deleted: string[];
    failed: number;
    failures: { id: string; reason: string }[];
  };
  pages: { verified: number; withNoindex: number; verifyFailures: string[] };
  authors: {
    distinct: number;
    usersWritten: number;
    usersSkipped: number;
    usersKeptExisting: number;
    usersFailed: number;
    notes: { user: string; reason: string }[];
    handleConflicts: HandleConflict[];
  };
  files: {
    written: number;
    skipped: number;
    failed: number;
    missingFromSnapshot: string[];
    referencedButNotServed: { path: string; posts: string[] }[];
  };
  dates: { earliest: string | null; latest: string | null };
  titleFidelity: { mismatches: { id: string; difference: unknown }[] };
  textFidelity: { checked: number; mismatches: { id: string; difference: unknown }[] };
  markdownRoundTrip: { mismatches: { id: string; difference: unknown }[] };
  linksDropped: { id: string; hrefs: string[] }[];
  externalImages: { id: string; srcs: string[] }[];
  unroutedPosts: string[];
  unservedImages: { id: string; paths: string[] }[];
  copies: string[][];
  /** Migrated posts in the target that this snapshot does not have. */
  stalePosts: string[];
  /** Posts in the snapshot that are not in the target after the run. */
  missingPosts: string[];
  warnings: { id: string; warnings: string[] }[];
  checks: Check[];
  ok: boolean;
}

export interface RunResult {
  report: MigrationReport;
  posts: PostResult[];
  users: UnitOutcome[];
  files: UnitOutcome[];
  targetPostCount: number;
}

const count = (outcomes: { status: string }[], status: string) =>
  outcomes.filter((o) => o.status === status).length;

function stripQuery(p: string): string {
  return p.split(/[?#]/)[0] ?? p;
}

export async function runMigration(opts: RunOptions): Promise<RunResult> {
  const log = opts.log ?? (() => undefined);
  const site = opts.site ?? DEFAULT_SITE;
  const dryRun = !opts.journal;
  const concurrency = opts.concurrency ?? 8;
  const batchSize = opts.batchSize ?? 50;
  const startedAt = new Date().toISOString();
  const ledger = opts.ledger;
  const resumed =
    ledger?.resume && opts.journal && opts.lock
      ? await reconcilePending(
          await ledger.db.entries(ledger.runId),
          opts.target,
          opts.journal,
          opts.lock,
          ledger,
        )
      : null;
  if (opts.journal) await ledger?.db.requireSettledPuts();
  const blocked = await ledger?.db.uncertainUnits(
    opts.targetDescription,
    resumed ? ledger.runId : undefined,
  );
  const replayBlobs = new Map<string, NonNullable<typeof resumed>[number]>();
  for (const entry of resumed ?? []) {
    if (entry.putReplayReady && entry.putSettled) replayBlobs.set(entry.key, entry);
    else if (isUncertain(entry)) blocked?.add(unitKey(entry.unitKind, entry.unit));
  }
  const sources = new Map<string, SourcePost>();
  const ctx: LoadContext = {
    target: opts.target,
    journal: opts.journal,
    ...(resumed ? { resumePosts: confirmedPosts(resumed), replayBlobs } : {}),
    ...(ledger
      ? {
          recordedPostRun: (id: string, writeId: string) => {
            const post = sources.get(id);
            if (!post) throw new Error(`No source hash for ${id}`);
            return ledger.db.recordedPostRun(opts.targetDescription, post, writeId);
          },
        }
      : {}),
    ...(blocked ? { blocked: (u: Unit) => blocked.has(unitKey(u.kind, u.unit)) } : {}),
    ...(opts.lock ? { lock: opts.lock } : {}),
  };

  // 1. Scan, keeping compact facts only.
  log(`Reading snapshot ${opts.reader.location}`);
  const metas: PostMeta[] = [];
  const scan = await scanSnapshot(opts.reader, {
    keepPosts: false,
    onPost: (p, entry) => {
      const sitePaths = new Set<string>();
      for (const src of linksAndImages(p.articleHtml).images) {
        const ref = classifyImage(src, p.id);
        if (ref.kind === 'site' && ref.path) sitePaths.add(stripQuery(ref.path));
      }
      metas.push({
        id: p.id,
        authorXUserId: p.authorXUserId,
        authorHandle: p.authorHandle,
        createdAt: p.createdAt,
        title: p.title,
        entry,
        copyHash: sha256(`${p.authorXUserId}\n${p.title ?? ''}\n${p.articleHtml}`),
        sitePaths: [...sitePaths],
      });
    },
  });
  metas.sort((a, b) => (a.id < b.id ? -1 : 1));
  const malformed = scan.objects.filter((o) => o.kind === 'malformed-post');
  log(`${scan.objects.length} objects read: ${metas.length} posts, ${malformed.length} malformed`);

  const snapshotHash = scan.manifestHash;
  if (ledger && snapshotHash !== ledger.snapshotHash)
    throw new Error('The snapshot manifest changed since the migration run was opened');
  const byKey = new Map(scan.manifest.keys.map((e) => [e.key, e]));
  const sourcePost = (m: PostMeta): SourcePost => ({
    id: m.id,
    hash: m.entry.sha256,
    author: m.authorXUserId,
    created: m.createdAt,
  });
  for (const meta of metas) {
    if (sources.has(meta.id)) throw new Error('The snapshot contains duplicate post IDs');
    sources.set(meta.id, sourcePost(meta));
  }
  if (ledger && !dryRun) {
    const posts = [
      ...sources.values(),
      ...malformed.map(({ key }) => {
        const entry = byKey.get(key);
        if (!entry) throw new Error(`Missing manifest entry for ${key}`);
        return { id: key, hash: entry.sha256 };
      }),
    ];
    if (posts.length !== new Set(posts.map((p) => p.id)).size)
      throw new Error('The snapshot contains duplicate post IDs');
    await ledger.db.prepare(ledger.runId, posts, ledger.fence);
    for (const o of malformed)
      await ledger.db.recordPost(ledger.runId, o.key, { status: 'failed' }, ledger.fence);
  }

  // 2. Legacy site files that posts embed.
  const referenced = new Map<string, string[]>();
  for (const m of metas)
    for (const p of m.sitePaths) referenced.set(p, [...(referenced.get(p) ?? []), m.id]);
  const fileUnits: Unit[] = [];
  const missingFromSnapshot: string[] = [];
  for (const p of [...new Set([...LEGACY_FILES, ...referenced.keys()])].sort()) {
    const name = p.replace(/^\/+/, '');
    const entry = byKey.get(name);
    const type = IMAGE_TYPES[name.split('.').pop()?.toLowerCase() ?? ''];
    const bytes = entry && type ? await opts.reader.readObject(entry) : null;
    if (!bytes || !type) {
      missingFromSnapshot.push(p);
      continue;
    }
    fileUnits.push(
      fileUnit({ key: legacyFileKey(p), body: decodeStoredBytes(bytes), contentType: type }),
    );
  }
  const files = await applyUnits(fileUnits, ctx, concurrency);
  const servedBlobs = new Set(files.filter((f) => f.status !== 'failed').map((f) => f.unit));
  const blobExists = new Map<string, Promise<boolean>>();
  const isServed = (key: string) => {
    if (servedBlobs.has(key)) return Promise.resolve(true);
    let p = blobExists.get(key);
    if (!p) {
      p = opts.target.blobGet(key).then((b) => b !== null);
      blobExists.set(key, p);
    }
    return p;
  };

  // 3. Posts, in batches.
  const results: PostResult[] = [];
  async function postFailed(id: string) {
    if (ledger && !dryRun)
      await ledger.db.recordPost(ledger.runId, id, { status: 'failed' }, ledger.fence);
  }
  const unservedImages: { id: string; paths: string[] }[] = [];
  for (let start = 0; start < metas.length; start += batchSize) {
    const batch = metas.slice(start, start + batchSize);
    log(`Posts ${start + 1} to ${start + batch.length} of ${metas.length}`);
    const units: Unit[] = [];
    const pending = new Map<
      string,
      {
        checks: PostChecks;
        externalImages: string[];
        meta: PostMeta;
        recordHash: string;
        pageHash: string;
        bodyHash: string;
        authorId: string;
        createdAt: string;
      }
    >();
    for (const meta of batch) {
      const read = await readEntry(opts.reader, meta.entry);
      const post = 'object' in read ? read.object.post : undefined;
      if (!post) {
        await postFailed(meta.id);
        results.push({
          id: meta.id,
          status: 'failed',
          reason: 'the snapshot changed while migrating',
          externalImages: [],
          verified: false,
        });
        continue;
      }
      const t = await transformPost(post, site);
      // Inline images must resolve through the public router to a file the target has.
      const unserved: string[] = [];
      for (const img of t.images) {
        if (img.kind !== 'site' || !img.path) continue;
        const route = routeRequest(stripQuery(img.path));
        if (route.kind !== 'file' || !(await isServed(route.key))) unserved.push(img.path);
      }
      if (unserved.length > 0) {
        unservedImages.push({ id: t.id, paths: unserved });
        t.blockers.push(`inline images not served by the new stack: ${unserved.join(' ')}`);
      }
      const externalImages = t.images.filter((i) => i.kind === 'external').map((i) => i.src);
      if (t.blockers.length > 0) {
        await postFailed(meta.id);
        results.push({
          id: t.id,
          status: 'failed',
          reason: t.blockers.join('; '),
          authorId: t.record.authorId,
          createdAt: t.record.createdAt,
          checks: t.checks,
          externalImages,
          verified: false,
        });
        continue;
      }
      const recordOp = t.ops.find((op) => op.key === postRecordKey(t.id) && op.store === 'kv');
      const pageOp = t.ops.find((op) => op.key === pageKey(t.id) && op.store === 'blob');
      const bodyOp = t.ops.find((op) => op.key === contentKey(t.id) && op.store === 'blob');
      if (!recordOp || !pageOp || !bodyOp)
        throw new Error(`publishPost did not write ${t.id}'s record, page and body`);
      pending.set(t.id, {
        checks: t.checks,
        externalImages,
        meta,
        recordHash: hashOp(recordOp),
        pageHash: hashOp(pageOp),
        bodyHash: hashOp(bodyOp),
        authorId: t.record.authorId,
        createdAt: t.record.createdAt,
      });
      units.push({ unit: t.id, kind: 'post', ops: t.ops });
    }
    const outcomes = await applyUnits(units, ctx, concurrency);
    for (const o of outcomes) {
      const p = pending.get(o.unit);
      if (!p) continue;
      if (o.status === 'deleted') {
        await postFailed(o.unit);
        // The author deleted it on the new stack: left deleted, not a failure.
        results.push({
          id: o.unit,
          status: 'deleted',
          ...(o.reason ? { reason: o.reason } : {}),
          externalImages: [],
          verified: false,
        });
        continue;
      }
      let verified = false;
      let reason = o.reason;
      let versionId: string | undefined;
      let writeId: string | undefined;
      if (!dryRun && o.status !== 'failed') {
        const [record, page, body] = await Promise.all([
          opts.target.kvGet(postRecordKey(o.unit)),
          opts.target.blobGet(pageKey(o.unit)),
          opts.target.blobGet(contentKey(o.unit)),
        ]);
        writeId = kvWriteId(record) ?? undefined;
        const owner = o.status === 'written' ? opts.journal?.runId : runIdOfWrite(writeId ?? null);
        const sameRun = (blob: typeof page, hash: string) =>
          owner
            ? isRunBlob(blob, owner, hash)
            : !ledger && blob !== null && sha256(blob.body) === hash;
        const recordOk = record !== null && kvContentHash(record) === p.recordHash;
        const pageOk =
          page !== null &&
          sameRun(page, p.pageHash) &&
          hasNoindex(parseDocument(new TextDecoder().decode(page.body)));
        const bodyOk = sameRun(body, p.bodyHash);
        verified =
          recordOk && pageOk && bodyOk && (!ledger || runIdOfWrite(writeId ?? null) === owner);
        versionId = page?.versionId;
        if (!verified) {
          const bad = [
            recordOk && (!ledger || runIdOfWrite(writeId ?? null) === owner) ? null : 'record',
            pageOk ? null : 'page',
            bodyOk ? null : 'body',
          ]
            .filter(Boolean)
            .join(' and ');
          reason = `read back from the target: the ${bad} does not match what was rebuilt`;
        }
      }
      const status = !dryRun && o.status !== 'failed' && !verified ? 'failed' : o.status;
      if (ledger && !dryRun) {
        await ledger.db.recordPost(
          ledger.runId,
          o.unit,
          {
            status: blocked?.has(unitKey('post', o.unit))
              ? 'uncertain'
              : status === 'written'
                ? 'imported'
                : status === 'skipped'
                  ? 'skipped'
                  : 'failed',
            ...(versionId ? { versionId } : {}),
            ...(writeId ? { writeId } : {}),
          },
          ledger.fence,
        );
      }
      results.push({
        id: o.unit,
        status,
        ...(reason ? { reason } : {}),
        authorId: p.authorId,
        createdAt: p.createdAt,
        checks: p.checks,
        externalImages: p.externalImages,
        verified,
      });
    }
  }

  // 4. Users for every author with a migrated post, then reconcile.
  const isMigrated = (r: PostResult) => r.status === 'written' || r.status === 'skipped';
  const okIds = new Set(results.filter(isMigrated).map((r) => r.id));
  const deletedIds = new Set(results.filter((r) => r.status === 'deleted').map((r) => r.id));
  const { users, handleConflicts } = buildUsers(metas.filter((m) => okIds.has(m.id)));
  const userOutcomes = await applyUnits(users.map(userUnit), ctx, concurrency);
  const notes: { user: string; reason: string }[] = [];
  for (const o of userOutcomes) {
    for (const n of o.notes) notes.push({ user: o.unit, reason: n });
    if (o.status === 'failed' && o.reason) notes.push({ user: o.unit, reason: o.reason });
  }

  const sourceIds = new Set([...metas.map((m) => m.id), ...malformed.map((o) => o.key)]);
  const targetLegacyIds = new Set<string>();
  const stalePosts: string[] = [];
  let targetPostCount = 0;
  for (const key of await opts.target.kvList('posts/')) {
    const id = key.slice('posts/'.length);
    const record = (await opts.target.kvGet(key)) as {
      source?: string;
      deleted?: boolean;
      state?: string;
    } | null;
    if (record && !record.deleted && record.state !== 'publishing') targetPostCount++;
    if (record?.source !== LEGACY_SOURCE) continue;
    targetLegacyIds.add(id);
    if (!sourceIds.has(id)) stalePosts.push(id);
  }
  const missingPosts = dryRun
    ? []
    : [...sourceIds].filter((id) => !targetLegacyIds.has(id) && !deletedIds.has(id)).sort();

  if (replayBlobs.size) {
    const key = replayBlobs.keys().next().value;
    throw new StopRun(
      `The resumed plan did not confirm the expired PUT for ${String(key)}. Review its journal`,
    );
  }
  return { report: buildReport(), posts: results, users: userOutcomes, files, targetPostCount };

  function buildReport(): MigrationReport {
    const failures = [
      ...malformed.map((o) => ({ id: o.key, reason: `malformed: ${o.reason ?? 'unreadable'}` })),
      ...results
        .filter((r) => r.status === 'failed')
        .map((r) => ({ id: r.id, reason: r.reason ?? 'failed' })),
    ].sort((a, b) => (a.id < b.id ? -1 : 1));
    const written = count(results, 'written');
    const skipped = count(results, 'skipped');
    const migrated = results.filter(isMigrated);
    const deleted = [...deletedIds].sort();
    const postsIn = metas.length + malformed.length;
    const verified = results.filter((r) => r.verified).length;
    const withNoindex = migrated.filter((r) => r.checks?.noindex).length;
    const notPosts = scan.objects.filter((o) => o.kind !== 'post' && o.kind !== 'malformed-post');
    const byKind: Partial<Record<ObjectKind, number>> = {};
    for (const o of scan.objects) byKind[o.kind] = (byKind[o.kind] ?? 0) + 1;
    const migratedAuthors = new Set(migrated.map((r) => r.authorId));
    const userIds = new Set(userOutcomes.filter((u) => u.status !== 'failed').map((u) => u.unit));
    const dates = migrated.flatMap((r) => (r.createdAt ? [r.createdAt] : [])).sort();
    const unrouted = results.filter((r) => r.checks && !r.checks.routed).map((r) => r.id);
    const copies = new Map<string, string[]>();
    for (const m of metas) copies.set(m.copyHash, [...(copies.get(m.copyHash) ?? []), m.id]);

    const checks: Check[] = [
      {
        name: 'manifest lists objectCount keys',
        ok: scan.manifest.objectCount === scan.manifest.keys.length,
        detail: `objectCount ${scan.manifest.objectCount}, keys ${scan.manifest.keys.length}`,
      },
      {
        name: 'every snapshot object was read',
        ok: scan.unreadable.length === 0 && scan.objects.length === scan.manifest.objectCount,
        detail: `read ${scan.objects.length}, unreadable ${scan.unreadable.length}, expected ${scan.manifest.objectCount}`,
      },
      {
        name: 'every object is classified',
        ok: metas.length + malformed.length + notPosts.length === scan.objects.length,
        detail: `posts ${metas.length} + malformed ${malformed.length} + not posts ${notPosts.length} = ${scan.objects.length}`,
      },
      {
        name: 'posts in = written + skipped + deleted on the new stack + failed',
        ok: postsIn === written + skipped + deleted.length + failures.length,
        detail: `${postsIn} = ${written} + ${skipped} + ${deleted.length} + ${failures.length}`,
      },
      {
        name: 'every post URL is served by the new router as that post',
        ok: unrouted.length === 0,
        detail: `${unrouted.length} not routed`,
      },
      {
        name: 'every inline image is served by the new stack',
        ok: unservedImages.length === 0,
        detail: `${unservedImages.length} posts with unserved images`,
      },
      dryRun
        ? {
            name: 'every planned page has robots noindex, nofollow',
            ok: withNoindex === migrated.length,
            detail: `${withNoindex} of ${migrated.length}`,
          }
        : {
            name: 'every migrated post is in the target, read back and matching, with noindex',
            ok: verified === migrated.length && verified === written + skipped,
            detail: `${verified} verified of ${written + skipped} migrated`,
          },
      {
        name: 'no post failed or is missing',
        ok: failures.length === 0 && missingPosts.length === 0,
        detail: `${failures.length} failed, ${missingPosts.length} missing from the target`,
      },
      {
        name: 'target and snapshot hold the same migrated posts',
        ok: stalePosts.length === 0 && missingPosts.length === 0,
        detail: dryRun
          ? `${stalePosts.length} in the target but not the snapshot`
          : `${targetLegacyIds.size} in the target, ${sourceIds.size} in the snapshot, ${stalePosts.length} stale`,
      },
      {
        name: 'every migrated author has a user',
        ok: [...migratedAuthors].every((a) => a !== undefined && userIds.has(a)),
        detail: `${migratedAuthors.size} authors, ${userIds.size} users`,
      },
      {
        name: 'legacy site files written',
        ok: files.every((f) => f.status !== 'failed'),
        detail: `${count(files, 'written')} written, ${count(files, 'skipped')} unchanged, ${missingFromSnapshot.length} not in snapshot`,
      },
    ];

    return {
      dryRun,
      startedAt,
      finishedAt: new Date().toISOString(),
      target: opts.targetDescription,
      snapshot: {
        location: opts.reader.location,
        takenAt: scan.manifest.takenAt,
        manifestObjectCount: scan.manifest.objectCount,
        manifestKeys: scan.manifest.keys.length,
        manifestSha256: snapshotHash,
        unreadable: scan.unreadable,
      },
      objects: {
        read: scan.objects.length,
        byKind,
        notPosts: notPosts.map((o) => ({
          key: o.key,
          kind: o.kind,
          ...(o.reason ? { reason: o.reason } : {}),
        })),
      },
      posts: { in: postsIn, written, skipped, deleted, failed: failures.length, failures },
      pages: {
        verified,
        withNoindex,
        verifyFailures: results.filter((r) => r.reason?.startsWith('read back')).map((r) => r.id),
      },
      authors: {
        distinct: migratedAuthors.size,
        usersWritten: count(userOutcomes, 'written'),
        usersSkipped: count(userOutcomes, 'skipped'),
        usersKeptExisting: count(userOutcomes, 'kept-existing'),
        usersFailed: count(userOutcomes, 'failed'),
        notes,
        handleConflicts,
      },
      files: {
        written: count(files, 'written'),
        skipped: count(files, 'skipped'),
        failed: count(files, 'failed'),
        missingFromSnapshot,
        referencedButNotServed: [...referenced.entries()]
          .filter(([p]) => !LEGACY_FILES.includes(p))
          .map(([p, posts]) => ({ path: p, posts })),
      },
      dates: { earliest: dates[0] ?? null, latest: dates[dates.length - 1] ?? null },
      titleFidelity: {
        mismatches: results
          .filter((r) => r.checks && !r.checks.titleMatches)
          .map((r) => ({ id: r.id, difference: r.checks?.titleDifference ?? null })),
      },
      textFidelity: {
        checked: results.filter((r) => r.checks).length,
        mismatches: results
          .filter((r) => r.checks && !r.checks.textMatches)
          .map((r) => ({ id: r.id, difference: r.checks?.textDifference ?? null })),
      },
      markdownRoundTrip: {
        mismatches: results
          .filter((r) => r.checks && !r.checks.markdownRoundTrip)
          .map((r) => ({ id: r.id, difference: r.checks?.markdownDifference ?? null })),
      },
      linksDropped: results
        .filter((r) => (r.checks?.linksDropped.length ?? 0) > 0)
        .map((r) => ({ id: r.id, hrefs: r.checks?.linksDropped ?? [] })),
      externalImages: results
        .filter((r) => r.externalImages.length > 0)
        .map((r) => ({ id: r.id, srcs: r.externalImages })),
      unroutedPosts: unrouted,
      unservedImages,
      copies: [...copies.values()].filter((g) => g.length > 1).map((g) => g.sort()),
      stalePosts: stalePosts.sort(),
      missingPosts,
      warnings: scan.objects
        .filter((o) => o.warnings.length > 0)
        .map((o) => ({ id: o.key, warnings: o.warnings })),
      checks,
      ok: checks.every((c) => c.ok),
    };
  }
}

/** The printed summary. Counts stay in the local report and terminal, never in git. */
export function formatReport(r: MigrationReport): string {
  const lines: string[] = [];
  lines.push(r.dryRun ? 'Migration plan (dry run, target unchanged)' : 'Migration run');
  lines.push(`  snapshot ${r.snapshot.location} (taken ${r.snapshot.takenAt})`);
  lines.push(`  target   ${r.target}`);
  lines.push('');
  const verb = r.dryRun ? 'would write' : 'written';
  lines.push(
    `Posts in ${r.posts.in}: ${verb} ${r.posts.written}, unchanged ${r.posts.skipped}, deleted on the new stack ${r.posts.deleted.length}, failed ${r.posts.failed}`,
  );
  lines.push(
    r.dryRun
      ? `Pages with noindex ${r.pages.withNoindex}`
      : `Pages read back and verified ${r.pages.verified}`,
  );
  lines.push(
    `Authors ${r.authors.distinct}: users ${verb} ${r.authors.usersWritten}, unchanged ${r.authors.usersSkipped}, kept existing ${r.authors.usersKeptExisting}`,
  );
  lines.push(`Dates ${r.dates.earliest ?? '-'} to ${r.dates.latest ?? '-'}`);
  lines.push(`Legacy site files ${verb} ${r.files.written}, unchanged ${r.files.skipped}`);
  const kinds = Object.entries(r.objects.byKind)
    .map(([k, n]) => `${k} ${n}`)
    .join(', ');
  lines.push(`Objects read ${r.objects.read} (${kinds})`);
  lines.push('');
  for (const c of r.checks) lines.push(`${c.ok ? 'ok  ' : 'FAIL'} ${c.name}: ${c.detail}`);
  const lists: [string, unknown[]][] = [
    ['Failed posts', r.posts.failures.map((f) => `${f.id}: ${f.reason}`)],
    ['Posts missing from the target', r.missingPosts],
    ['Posts deleted on the new stack (left deleted)', r.posts.deleted],
    ['Unreadable snapshot objects', r.snapshot.unreadable.map((u) => `${u.key}: ${u.reason}`)],
    ['Post URLs the new router does not serve', r.unroutedPosts],
    [
      'Inline images the new stack does not serve',
      r.unservedImages.map((u) => `${u.id}: ${u.paths.join(' ')}`),
    ],
    [
      'Title mismatches',
      r.titleFidelity.mismatches.map((m) => `${m.id} ${JSON.stringify(m.difference)}`),
    ],
    [
      'Text mismatches',
      r.textFidelity.mismatches.map((m) => `${m.id} ${JSON.stringify(m.difference)}`),
    ],
    [
      'Markdown round-trip differences (not blocking)',
      r.markdownRoundTrip.mismatches.map((m) => m.id),
    ],
    [
      'Links the sanitizer dropped (text kept)',
      r.linksDropped.map((l) => `${l.id}: ${l.hrefs.join(' ')}`),
    ],
    [
      'Posts with external images (shown as links)',
      r.externalImages.map((e) => `${e.id}: ${e.srcs.length}`),
    ],
    [
      'Site files posts embed but routing does not list',
      r.files.referencedButNotServed.map((f) => `${f.path} (${f.posts.join(' ')})`),
    ],
    ['Legacy site files missing from the snapshot', r.files.missingFromSnapshot],
    ['Copies of one post at several URLs', r.copies.map((c) => c.join(' = '))],
    [
      'Handle conflicts',
      r.authors.handleConflicts.map(
        (h) => `@${h.handle}: ${h.winner} keeps it, not ${h.losers.join(' ')}`,
      ),
    ],
    ['User notes', r.authors.notes.map((n) => `${n.user}: ${n.reason}`)],
    ['Migrated posts no longer in this snapshot (not deleted by the migration)', r.stalePosts],
  ];
  for (const [title, items] of lists) {
    if (items.length === 0) continue;
    lines.push('');
    lines.push(`${title}:`);
    for (const item of items.slice(0, 50)) lines.push(`  ${String(item)}`);
    if (items.length > 50) lines.push(`  and ${items.length - 50} more (see report.json)`);
  }
  lines.push('');
  lines.push(r.ok ? 'All checks passed.' : 'Some checks FAILED.');
  return lines.join('\n');
}

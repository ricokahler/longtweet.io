import { randomUUID } from 'node:crypto';
import { RDSDataClient, type SqlParameter } from '@aws-sdk/client-rds-data';
import { DataApi, OWNER_DATABASE, parameter } from '../../../src/server/owner-db/data';
import type { SiteInfo } from '../../../src/server/posts/store';
import { sha256 } from '../util/common';
import {
  LedgerUnavailable,
  LockLost,
  StopRun,
  type IntentLine,
  type JournalEntry,
  type OutcomeLine,
  type WriteJournal,
} from './journal';
import type { TargetSpec } from './target';
import { isAddressableVersion } from './store';

/** Allows more than three one-minute PUT deadlines before a final version check. */
export const PUT_SETTLE_MS = 15 * 60_000;

export interface BackupProof {
  dynamodb: string;
  aurora: string;
}

export interface LedgerRun {
  id: string;
  mode: 'dry-run' | 'apply' | 'rollback';
  snapshotHash: string;
  snapshotLocation: string;
  target: string;
  targetSpec: TargetSpec;
  site: SiteInfo;
  operator: string;
  startedAt?: string;
  backups?: BackupProof;
  rollbackOf?: string;
}

export interface RunCounts {
  expected: number;
  imported: number;
  skipped: number;
  failed: number;
  uncertain: number;
}

export interface SourcePost {
  id: string;
  hash: string;
  author?: string;
  created?: string;
}

export interface PostOutcome {
  status: 'imported' | 'skipped' | 'failed' | 'uncertain';
  versionId?: string;
  writeId?: string;
}

interface Finish extends RunCounts {
  status: 'completed' | 'failed' | 'interrupted';
  mismatch?: boolean;
  dynamodb?: number;
  s3?: number;
}

const params = (values: Record<string, string | number | null | undefined>): SqlParameter[] =>
  Object.entries(values).map(([name, value]) =>
    value === null || value === undefined
      ? { name, value: { isNull: true } }
      : parameter(name, value),
  );

export const unitKey = (kind: string, id: string) => JSON.stringify([kind, id]);

export const isUncertain = (e: JournalEntry) =>
  e.status === 'ambiguous' ||
  (e.status === 'done' &&
    (e.predecessorUnconfirmed || (e.store === 'blob' && !isAddressableVersion(e.versionId))));

// Lock the run row so ownership changes serialize with statements made by a runner.
const ownedRun = `SELECT 1 FROM migration_runs
  WHERE run_id = :id AND write_fence = :fence FOR UPDATE`;

const uncertainWrite = `(w.outcome IS NULL OR w.outcome->>'status' = 'ambiguous' OR w.outcome @> '{"predecessorUnconfirmed":true}'
  OR (w.outcome->>'status' = 'done' AND w.intent->>'store' = 'blob'
    AND COALESCE(w.outcome->>'versionId', '') IN ('', 'null')))`;

export class MigrationLedger {
  #unavailable?: LedgerUnavailable;

  constructor(private readonly db: Pick<DataApi, 'execute' | 'json'>) {}

  assertAvailable() {
    if (this.#unavailable) throw this.#unavailable;
  }

  async #query<T>(query: () => Promise<T>): Promise<T> {
    this.assertAvailable();
    try {
      const result = await query();
      this.assertAvailable();
      return result;
    } catch (cause) {
      this.#unavailable ??= new LedgerUnavailable(
        'Migration ledger unavailable. Check the database connection and use the run ID to resume.',
        { cause },
      );
      throw this.#unavailable;
    }
  }

  #execute(sql: string, values: Parameters<typeof params>[0] = {}) {
    return this.#query(() => this.db.execute(sql, params(values)));
  }

  #json<T>(sql: string, values: Parameters<typeof params>[0] = {}) {
    return this.#query(() => this.db.json<T>(sql, params(values)));
  }

  async ping() {
    await this.#execute('SELECT run_id FROM migration_runs LIMIT 0');
  }

  databaseNow() {
    return this.#json<string>('SELECT to_json(now())::text');
  }

  async start(run: LedgerRun, fence = 0) {
    await this.#execute(
      `INSERT INTO migration_runs
        (run_id, mode, snapshot_hash, snapshot_location, target, target_spec, site, operator,
         dynamodb_backup_arn, aurora_snapshot_id, rollback_of, started_at, write_fence)
       VALUES (:id, :mode, :hash, :location, :target, CAST(:spec AS jsonb), CAST(:site AS jsonb),
        :operator, :dynamo, :aurora, :rollback, COALESCE(CAST(:started AS timestamptz), now()), :fence)`,
      {
        id: run.id,
        mode: run.mode,
        hash: run.snapshotHash,
        location: run.snapshotLocation,
        target: run.target,
        spec: JSON.stringify(run.targetSpec),
        site: JSON.stringify(run.site),
        operator: run.operator,
        started: run.startedAt,
        fence,
        dynamo: run.backups?.dynamodb,
        aurora: run.backups?.aurora,
        rollback: run.rollbackOf,
      },
    );
  }

  run(id: string) {
    return this.#json<
      (LedgerRun & { startedAt: string; status: string; writeFence: number }) | null
    >(
      `SELECT COALESCE((SELECT json_build_object(
         'id', run_id, 'mode', mode, 'snapshotHash', snapshot_hash,
         'snapshotLocation', snapshot_location, 'target', target, 'targetSpec', target_spec,
         'site', site, 'operator', operator, 'startedAt', started_at, 'status', status, 'rollbackOf', rollback_of,
         'backups', json_build_object('dynamodb', dynamodb_backup_arn, 'aurora', aurora_snapshot_id),
         'writeFence', write_fence
       ) FROM migration_runs WHERE run_id = :id), 'null'::json)::text`,
      { id },
    );
  }

  async resume(id: string) {
    await this.#execute(
      `UPDATE migration_runs SET status = 'running', finished_at = NULL WHERE run_id = :id`,
      { id },
    );
  }

  async resumeApply(id: string, fence: number) {
    const result = await this.#execute(
      `UPDATE migration_runs
       SET status = 'running', finished_at = NULL, write_fence = :fence
       WHERE run_id = :id AND status <> 'completed' AND write_fence < :fence`,
      { id, fence },
    );
    if (!result.numberOfRecordsUpdated) throw new LockLost('The apply run was superseded');
  }

  async prepare(id: string, posts: SourcePost[], fence: number) {
    const result = await this.#execute(
      'UPDATE migration_runs SET expected = :expected WHERE run_id = :id AND write_fence = :fence',
      { id, expected: posts.length, fence },
    );
    if (!result.numberOfRecordsUpdated) throw new LockLost('The apply run was superseded');
    for (let start = 0; start < posts.length; start += 100) {
      await this.#execute(
        `WITH owned AS (${ownedRun})
         INSERT INTO migration_ledger
          (run_id, legacy_post_id, source_hash, author_id, created_date, status)
         SELECT :id, p.id, p.hash, p.author, p.created, 'pending'
         FROM owned CROSS JOIN jsonb_to_recordset(CAST(:posts AS jsonb))
           AS p(id text, hash text, author text, created timestamptz)
         ON CONFLICT (run_id, legacy_post_id) DO NOTHING`,
        { id, fence, posts: JSON.stringify(posts.slice(start, start + 100)) },
      );
    }
  }

  async recordPost(id: string, post: string, outcome: PostOutcome, fence: number) {
    await this.#execute(
      `WITH owned AS (${ownedRun})
       UPDATE migration_ledger SET
         status = CASE
           WHEN EXISTS (
             SELECT 1 FROM migration_writes AS w
             WHERE w.run_id = :id AND w.intent->>'unitKind' = 'post'
               AND w.intent->>'unit' = :post AND ${uncertainWrite}
           ) THEN 'uncertain'
           WHEN :status = 'skipped' AND (
             status = 'imported' OR EXISTS (
               SELECT 1 FROM migration_writes WHERE run_id = :id AND intent->>'unitKind' = 'post' AND intent->>'unit' = :post
                 AND intent->>'key' = 'posts/' || :post AND outcome->>'status' = 'done'
                 AND intent->>'writeId' = :write
             )
           ) THEN 'imported'
           ELSE :status END,
         s3_version_id = COALESCE(:version, s3_version_id),
         write_id = COALESCE(:write, write_id), updated_at = now()
       WHERE run_id = :id AND legacy_post_id = :post AND EXISTS (SELECT 1 FROM owned)`,
      {
        id,
        post,
        fence,
        status: outcome.status,
        version: outcome.versionId,
        write: outcome.writeId,
      },
    );
  }

  recordedPostRun(target: string, post: SourcePost, writeId: string) {
    return this.#json<string | null>(
      `SELECT COALESCE((SELECT to_json(p.run_id)
         FROM migration_ledger AS p JOIN migration_runs AS r USING (run_id)
         WHERE r.target = :target AND r.mode = 'apply' AND p.legacy_post_id = :post AND p.source_hash = :hash
           AND p.status = 'imported' AND p.rolled_back_at IS NULL AND p.write_id = :write_id
         ORDER BY r.started_at DESC LIMIT 1
       ), 'null'::json)::text`,
      { target, post: post.id, hash: post.hash, write_id: writeId },
    );
  }

  async uncertainUnits(target: string, resumeRunId?: string) {
    const result = new Set<string>();
    let cursor = '';
    for (;;) {
      const rows = await this.#json<{ kind: string; id: string; cursor: string }[]>(
        `SELECT COALESCE(json_agg(page), '[]'::json)::text FROM (
           SELECT DISTINCT (w.intent->>'unitKind') AS kind, (w.intent->>'unit') AS id,
             ((w.intent->>'unitKind') || ':' || (w.intent->>'unit')) AS cursor
           FROM migration_writes AS w JOIN migration_runs AS r USING (run_id)
           WHERE r.target = :target
             AND ${uncertainWrite}
             AND NOT (r.run_id = COALESCE(:resume, '') AND w.put_replay_ready AND w.put_settled
                      AND (w.outcome IS NULL OR w.outcome->>'status' = 'ambiguous'))
             AND ((w.intent->>'unitKind') || ':' || (w.intent->>'unit')) > :cursor
           ORDER BY cursor LIMIT 50
         ) AS page`,
        { target, cursor, resume: resumeRunId },
      );
      for (const row of rows) result.add(unitKey(row.kind, row.id));
      const last = rows.at(-1);
      if (!last) return result;
      cursor = last.cursor;
    }
  }

  counts(id: string) {
    return this.#json<RunCounts>(
      `SELECT json_build_object(
         'expected', (SELECT expected FROM migration_runs WHERE run_id = :id),
         'imported', count(*) FILTER (WHERE p.status = 'imported'),
         'skipped', count(*) FILTER (WHERE p.status = 'skipped'),
         'failed', count(*) FILTER (WHERE p.status = 'failed'),
         'uncertain', count(*) FILTER (WHERE p.status = 'uncertain' OR EXISTS (
           SELECT 1 FROM migration_writes AS w WHERE w.run_id = p.run_id
           AND w.intent->>'unitKind' = 'post' AND w.intent->>'unit' = p.legacy_post_id
           AND ${uncertainWrite}
         ))
       )::text FROM migration_ledger AS p WHERE p.run_id = :id`,
      { id },
    );
  }

  async finish(id: string, result: Finish, fence = 0) {
    const update = await this.#execute(
      `UPDATE migration_runs SET
         finished_at = now(), status = :status, expected = :expected, imported = :imported,
         skipped = :skipped, failed = :failed, uncertain = :uncertain, count_mismatch = :mismatch = 1,
         dynamodb_count = :dynamodb, s3_count = :s3 WHERE run_id = :id AND write_fence = :fence`,
      {
        id,
        fence,
        status: result.status,
        expected: result.expected,
        imported: result.imported,
        skipped: result.skipped,
        failed: result.failed,
        uncertain: result.uncertain,
        mismatch: Number(result.mismatch ?? false),
        dynamodb: result.dynamodb,
        s3: result.s3,
      },
    );
    return Boolean(update.numberOfRecordsUpdated);
  }

  async entries(id: string) {
    const all: JournalEntry[] = [];
    let after = 0;
    for (;;) {
      const rows = await this.#execute(
        `SELECT intent::text, outcome::text, json_strip_nulls(json_build_object(
           'putSentAt', put_sent_at, 'putAttemptId', put_attempt,
           'putSettled', NULLIF(put_settled, false),
           'putRefused', NULLIF(put_refused, false), 'putReplayReady', NULLIF(put_replay_ready, false),
           'expiredPuts', NULLIF(ARRAY(SELECT unnest(put_expired_attempts)
                                     EXCEPT SELECT unnest(put_expired_receipts)), '{}')
         ))::text
         FROM migration_writes
         WHERE run_id = :id AND seq > :after ORDER BY seq LIMIT 100`,
        { id, after },
      );
      const page = rows.records ?? [];
      if (page.length === 0) return all;
      for (const [a, b, attempts] of page) {
        const intent = JSON.parse(a?.stringValue ?? '') as IntentLine;
        const outcome = b?.stringValue ? (JSON.parse(b.stringValue) as OutcomeLine) : null;
        const put = JSON.parse(attempts?.stringValue ?? '{}') as Pick<
          JournalEntry,
          | 'putSentAt'
          | 'putAttemptId'
          | 'putSettled'
          | 'putRefused'
          | 'putReplayReady'
          | 'expiredPuts'
        >;
        all.push({
          ...intent,
          ...outcome,
          status: outcome?.status ?? 'ambiguous',
          ...put,
        });
        after = intent.seq;
      }
    }
  }

  async settlePut(
    id: string,
    seq: number,
    fence: number,
    settlement: 'visible' | 'refused' | 'unstarted' | 'expired-replayed',
  ) {
    const result = await this.#execute(
      `WITH owned AS (${ownedRun})
       UPDATE migration_writes SET put_settled = true,
         put_replay_ready = CASE WHEN :settlement = 'visible' THEN false
           ELSE put_replay_ready OR :settlement = 'expired-replayed' END,
         put_expired_attempts = CASE WHEN :settlement = 'expired-replayed'
           THEN array_append(put_expired_attempts, put_attempt) ELSE put_expired_attempts END,
         outcome = CASE WHEN :settlement IN ('unstarted', 'refused')
           AND NOT put_replay_ready AND outcome->>'versionId' IS NULL
           THEN jsonb_build_object('type', 'outcome', 'seq', seq, 'status', 'not-applied',
             'reason', CASE WHEN put_sent_at IS NULL THEN 'PUT was never sent'
                           ELSE 'S3 definitively refused the recorded PUT attempt' END)
           ELSE outcome END
       WHERE run_id = :id AND seq = :seq AND intent->>'store' = 'blob'
         AND NOT put_settled AND (outcome IS NULL OR outcome->>'status' = 'ambiguous')
         AND EXISTS (SELECT 1 FROM owned)
         AND (:settlement = 'visible'
           OR (:settlement = 'unstarted' AND put_sent_at IS NULL)
           OR (:settlement = 'refused' AND put_refused)
           OR (:settlement = 'expired-replayed' AND put_sent_at <=
               clock_timestamp() - CAST(:settle_seconds AS integer) * interval '1 second'
               AND outcome->>'versionId' IS NULL))`,
      { id, seq, fence, settlement, settle_seconds: PUT_SETTLE_MS / 1000 },
    );
    if (!result.numberOfRecordsUpdated) throw new LockLost('The pending PUT could not be settled');
  }

  async confirmExpiredPuts(id: string, seq: number, attempts: string[]) {
    await this.#execute(
      `UPDATE migration_writes SET put_expired_receipts = ARRAY(
         SELECT unnest(put_expired_receipts) UNION
         SELECT attempt FROM unnest(put_expired_attempts) AS attempt
         WHERE attempt IN (SELECT jsonb_array_elements_text(CAST(:attempts AS jsonb)))
       )
       WHERE run_id = :id AND seq = :seq`,
      { id, seq, attempts: JSON.stringify(attempts) },
    );
  }

  async journal(id: string, fence: number): Promise<WriteJournal> {
    let seq = await this.#json<number>(
      'SELECT COALESCE(max(seq), 0)::text FROM migration_writes WHERE run_id = :id',
      { id },
    );
    return {
      runId: id,
      assertAvailable: () => this.assertAvailable(),
      backup: async (bytes) => {
        const name = sha256(bytes);
        const encoded = Buffer.from(bytes).toString('base64');
        const chunks = encoded.match(/.{1,40000}/g) ?? [''];
        await this.#execute(
          `INSERT INTO migration_backups (run_id, name, part, bytes)
           SELECT :id, :name, part, bytes
           FROM jsonb_array_elements_text(CAST(:chunks AS jsonb)) WITH ORDINALITY AS x(bytes, part)
           ON CONFLICT DO NOTHING`,
          { id, name, chunks: JSON.stringify(chunks) },
        );
        return name;
      },
      intent: async (entry) => {
        const next = ++seq;
        const writeId = `${id}:${next}`;
        const intent = { type: 'intent', seq: next, writeId, ...entry };
        const insert = await this.#execute(
          `WITH owned AS (${ownedRun})
           INSERT INTO migration_writes (run_id, seq, intent)
           SELECT :id, :seq, CAST(:intent AS jsonb) FROM owned`,
          { id, fence, seq: next, intent: JSON.stringify(intent) },
        );
        if (!insert.numberOfRecordsUpdated) throw new LockLost('The apply journal was superseded');
        return { seq: next, writeId };
      },
      beginPut: async (seq, hash, previous) => {
        const attempt = randomUUID();
        const result = await this.#execute(
          `WITH owned AS (${ownedRun})
           UPDATE migration_writes AS w
           SET put_started_at = clock_timestamp(), put_sent_at = NULL, put_attempt = :attempt,
             put_precondition = CAST(:previous AS jsonb), put_refused = false, put_settled = false
           WHERE w.run_id = :id AND w.seq = :seq AND w.intent->>'store' = 'blob'
             AND w.intent->>'sha256' = :hash AND EXISTS (SELECT 1 FROM owned)
             AND ((w.outcome IS NULL AND NOT w.put_settled AND
                   (w.put_sent_at IS NULL OR w.put_refused)) OR
                  (w.put_replay_ready AND (w.put_settled OR w.put_refused)))
             AND NOT EXISTS (
               SELECT 1 FROM migration_writes AS same_key WHERE same_key.run_id = :id
                 AND same_key.intent->>'store' = 'blob'
                 AND same_key.intent->>'key' = w.intent->>'key'
                 AND same_key.intent->>'sha256' <> :hash
             )
             AND NOT EXISTS (
               SELECT 1 FROM migration_writes AS pending
               WHERE pending.run_id = :id AND pending.seq <> :seq
                 AND pending.put_sent_at IS NOT NULL AND NOT pending.put_settled
                 AND (pending.outcome IS NULL OR pending.outcome->>'status' = 'ambiguous')
             )`,
          { id, seq, fence, attempt, hash, previous: JSON.stringify(previous) },
        );
        if (!result.numberOfRecordsUpdated)
          throw new StopRun(
            'Cannot arm the PUT: the planned bytes changed, a PUT is pending, or the fence was lost',
          );
        return {
          id: attempt,
          sent: async () => {
            const sent = await this.#execute(
              `WITH owned AS (${ownedRun})
               UPDATE migration_writes SET put_sent_at = clock_timestamp()
               WHERE run_id = :id AND seq = :seq AND put_attempt = :attempt
                 AND put_sent_at IS NULL AND NOT put_settled AND EXISTS (SELECT 1 FROM owned)`,
              { id, seq, fence, attempt },
            );
            if (!sent.numberOfRecordsUpdated) throw new LockLost('The armed S3 PUT was superseded');
          },
          refused: async () => {
            await this.#execute(
              `UPDATE migration_writes SET
                 put_refused = put_refused OR put_attempt = :attempt,
                 put_expired_receipts = CASE WHEN :attempt = ANY(put_expired_attempts)
                   AND NOT :attempt = ANY(put_expired_receipts)
                   THEN array_append(put_expired_receipts, :attempt) ELSE put_expired_receipts END
               WHERE run_id = :id AND seq = :seq
                 AND (put_attempt = :attempt OR :attempt = ANY(put_expired_attempts))`,
              { id, seq, attempt },
            );
          },
        };
      },
      outcome: async (seq, status, extra) => {
        await this.#execute(
          `WITH owned AS (${ownedRun}), recorded AS (
             UPDATE migration_writes SET outcome = CAST(:outcome AS jsonb),
               put_replay_ready = CASE WHEN :status = 'done' THEN false ELSE put_replay_ready END
             WHERE run_id = :id AND seq = :seq AND EXISTS (SELECT 1 FROM owned)
               AND (outcome IS NULL
                 OR (outcome->>'status' = 'ambiguous' AND :status = 'done')
                 OR (outcome->>'status' = 'done' AND :status = 'reverted'
                   AND NOT outcome @> '{"predecessorUnconfirmed":true}'))
             RETURNING intent, outcome
           )
           UPDATE migration_ledger SET
             s3_version_id = CASE WHEN recorded.intent->>'store' = 'blob'
               THEN recorded.outcome->>'versionId' ELSE s3_version_id END,
             write_id = CASE WHEN recorded.intent->>'store' = 'kv'
               THEN recorded.intent->>'writeId' ELSE write_id END,
             updated_at = now()
           FROM recorded WHERE run_id = :id AND recorded.intent->>'unitKind' = 'post'
             AND legacy_post_id = recorded.intent->>'unit'
             AND recorded.intent->>'key' = 'posts/' || legacy_post_id
             AND recorded.outcome->>'status' = 'done'`,
          {
            id,
            fence,
            seq,
            status,
            outcome: JSON.stringify({ type: 'outcome', seq, status, ...extra }),
          },
        );
      },
    };
  }

  async readBackup(id: string, name: string) {
    const result = await this.#execute(
      'SELECT bytes FROM migration_backups WHERE run_id = :id AND name = :name ORDER BY part',
      { id, name },
    );
    const bytes = Buffer.from(
      result.records?.map(([v]) => v?.stringValue ?? '').join('') ?? '',
      'base64',
    );
    if (sha256(bytes) !== name) throw new Error('Migration ledger backup is missing or corrupt');
    return bytes;
  }

  hasRollback(id: string) {
    return this.#json<boolean>(
      "SELECT EXISTS (SELECT 1 FROM migration_runs WHERE mode = 'rollback' AND rollback_of = :id)::text",
      { id },
    );
  }

  async prepareRollback(run: string, original: string) {
    await this.#execute(
      `INSERT INTO migration_ledger
        (run_id, legacy_post_id, source_hash, author_id, created_date, s3_version_id, write_id, status)
       SELECT :run, legacy_post_id, source_hash, author_id, created_date, s3_version_id, write_id, 'skipped'
       FROM migration_ledger WHERE run_id = :original
       ON CONFLICT (run_id, legacy_post_id) DO NOTHING`,
      { run, original },
    );
    await this.#execute(
      `UPDATE migration_runs SET expected = (
         SELECT count(*) FROM migration_ledger WHERE run_id = :run
       ) WHERE run_id = :run`,
      { run },
    );
  }

  async recordRollback(
    run: string,
    original: string,
    post: string,
    status: 'restored' | 'skipped' | 'failed' | 'uncertain',
  ) {
    await this.#execute(
      `WITH restored AS (
         UPDATE migration_ledger SET rolled_back_at = now()
         WHERE run_id = :original AND legacy_post_id = :post AND :status = 'restored'
       )
       UPDATE migration_ledger SET
         status = CASE WHEN :status = 'restored' THEN 'imported'
                       WHEN :status = 'skipped' AND status = 'imported' THEN status
                       ELSE :status END,
         updated_at = now()
       WHERE run_id = :run AND legacy_post_id = :post`,
      { run, original, post, status },
    );
  }
}

export function openLedger(spec?: TargetSpec) {
  const connection = spec?.kind === 'aws' ? spec.ledger : undefined;
  const resourceArn =
    spec?.kind === 'aws' ? connection?.cluster : process.env.MIGRATION_CLUSTER_ARN;
  const secretArn = spec?.kind === 'aws' ? connection?.secret : process.env.MIGRATION_SECRET_ARN;
  if (!resourceArn || !secretArn)
    throw new LedgerUnavailable(
      'Migration ledger unavailable. Configure the cluster and migration secret ARNs.',
    );
  return new MigrationLedger(
    new DataApi(new RDSDataClient({ region: resourceArn.split(':')[3], maxAttempts: 1 }), {
      resourceArn,
      secretArn,
      database: OWNER_DATABASE,
    }),
  );
}

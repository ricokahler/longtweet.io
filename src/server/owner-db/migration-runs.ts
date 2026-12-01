import type { DataApi } from './data';

export interface MigrationRunSummary {
  id: string;
  mode: 'dry-run' | 'apply' | 'rollback';
  status: 'running' | 'completed' | 'failed' | 'interrupted';
  operator: string;
  startedAt: string;
  finishedAt: string | null;
  expected: number;
  imported: number;
  skipped: number;
  failed: number;
  uncertain: number;
  mismatch: boolean;
  dynamodb: number | null;
  s3: number | null;
}

export function readMigrationRuns(db: DataApi) {
  return db.json<MigrationRunSummary[]>(`
    SELECT COALESCE(json_agg(json_build_object(
      'id', run_id, 'mode', mode, 'status', status, 'operator', operator,
      'startedAt', started_at, 'finishedAt', finished_at,
      'expected', expected, 'imported', imported, 'skipped', skipped,
      'failed', failed, 'uncertain', uncertain, 'mismatch', count_mismatch,
      'dynamodb', dynamodb_count, 's3', s3_count
    ) ORDER BY started_at DESC, run_id DESC), '[]'::json)::text
    FROM (
      SELECT * FROM migration_run_summaries ORDER BY started_at DESC, run_id DESC LIMIT 25
    ) AS recent
  `);
}

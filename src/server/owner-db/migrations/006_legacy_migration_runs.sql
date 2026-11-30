CREATE TABLE migration_runs (
  run_id text PRIMARY KEY,
  mode text NOT NULL CHECK (mode IN ('dry-run', 'apply', 'rollback')),
  snapshot_hash text NOT NULL,
  snapshot_location text NOT NULL,
  target text NOT NULL,
  target_spec jsonb NOT NULL,
  site jsonb NOT NULL,
  operator text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  status text NOT NULL DEFAULT 'running'
    CHECK (status IN ('running', 'completed', 'failed', 'interrupted')),
  expected integer NOT NULL DEFAULT 0,
  imported integer NOT NULL DEFAULT 0,
  skipped integer NOT NULL DEFAULT 0,
  failed integer NOT NULL DEFAULT 0,
  uncertain integer NOT NULL DEFAULT 0,
  count_mismatch boolean NOT NULL DEFAULT false,
  dynamodb_count integer,
  s3_count integer,
  dynamodb_backup_arn text,
  aurora_snapshot_id text,
  rollback_of text REFERENCES migration_runs (run_id),
  CHECK (mode <> 'apply' OR (dynamodb_backup_arn IS NOT NULL AND aurora_snapshot_id IS NOT NULL)),
  CHECK (mode <> 'rollback' OR rollback_of IS NOT NULL)
);
-- statement
ALTER TABLE migration_ledger
  DROP CONSTRAINT migration_ledger_pkey,
  ALTER COLUMN author_id DROP NOT NULL,
  ALTER COLUMN created_date DROP NOT NULL,
  ADD COLUMN run_id text NOT NULL REFERENCES migration_runs (run_id),
  ADD COLUMN s3_version_id text,
  ADD COLUMN write_id text,
  ADD COLUMN rolled_back_at timestamptz;
-- statement
ALTER TABLE migration_ledger ADD PRIMARY KEY (run_id, legacy_post_id);
-- statement
CREATE INDEX migration_ledger_success ON migration_ledger (legacy_post_id, source_hash)
  WHERE status = 'imported' AND rolled_back_at IS NULL;
-- statement
CREATE TABLE migration_writes (
  run_id text NOT NULL REFERENCES migration_runs (run_id),
  seq integer NOT NULL,
  intent jsonb NOT NULL,
  outcome jsonb,
  PRIMARY KEY (run_id, seq)
);
-- statement
CREATE INDEX migration_writes_unit ON migration_writes (run_id, (intent->>'unitKind'), (intent->>'unit'), seq);
-- statement
CREATE INDEX migration_runs_rollback ON migration_runs (rollback_of) WHERE mode = 'rollback';
-- statement
CREATE TABLE migration_backups (
  run_id text NOT NULL REFERENCES migration_runs (run_id),
  name text NOT NULL,
  part integer NOT NULL,
  bytes text NOT NULL,
  PRIMARY KEY (run_id, name, part)
);
-- statement
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'longtweet_migration') THEN
    CREATE ROLE longtweet_migration NOLOGIN;
  END IF;
END
$$;
-- statement
CREATE FUNCTION configure_migration_role(migration_password text)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE format('ALTER ROLE longtweet_migration LOGIN PASSWORD %L', migration_password);
END
$$;
-- statement
CREATE VIEW migration_run_summaries AS
SELECT run_id, mode, operator, started_at, finished_at, status, expected, imported,
  skipped, failed, uncertain, count_mismatch, dynamodb_count, s3_count
FROM migration_runs;
-- statement
GRANT SELECT ON migration_run_summaries TO longtweet_admin;
-- statement
GRANT USAGE ON SCHEMA public TO longtweet_migration;
-- statement
GRANT SELECT, INSERT, UPDATE ON migration_runs, migration_ledger, migration_writes TO longtweet_migration;
-- statement
GRANT SELECT, INSERT ON migration_backups TO longtweet_migration;

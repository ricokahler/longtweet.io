ALTER TABLE migration_writes
  ADD COLUMN put_never_dispatched boolean NOT NULL DEFAULT false,
  ADD COLUMN put_legacy_recheck_at timestamptz;

-- statement
UPDATE migration_writes SET
  put_settled = put_settled OR (
    outcome->>'status' = 'done' AND COALESCE(outcome->>'versionId', '') NOT IN ('', 'null')
  ) IS TRUE,
  put_legacy_recheck_at = CASE WHEN NOT put_expired_attempts <@ put_expired_receipts
    THEN clock_timestamp() END
WHERE intent->>'store' = 'blob';

-- statement
CREATE TABLE migration_target_fences (target text PRIMARY KEY, token bigint NOT NULL);

-- statement
GRANT SELECT, INSERT, UPDATE ON migration_target_fences TO longtweet_migration;

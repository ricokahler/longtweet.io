ALTER TABLE migration_writes
  ADD COLUMN put_started_at timestamptz,
  ADD COLUMN put_settled boolean NOT NULL DEFAULT false;
-- statement
UPDATE migration_writes
SET put_started_at = clock_timestamp()
WHERE intent->>'store' = 'blob' AND (outcome IS NULL OR outcome->>'status' = 'ambiguous');

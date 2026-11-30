ALTER TABLE migration_writes
  ADD COLUMN put_sent_at timestamptz,
  ADD COLUMN put_precondition jsonb,
  ADD COLUMN put_replay_ready boolean NOT NULL DEFAULT false,
  ADD COLUMN put_expired_attempts text[] NOT NULL DEFAULT '{}',
  ADD COLUMN put_expired_receipts text[] NOT NULL DEFAULT '{}';

-- statement
-- Previous runners did not distinguish an armed attempt from a sent one.
UPDATE migration_writes
SET put_sent_at = put_started_at, put_attempt = 'legacy'
WHERE put_started_at IS NOT NULL;

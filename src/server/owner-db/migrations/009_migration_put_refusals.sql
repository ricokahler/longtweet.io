ALTER TABLE migration_writes
  ADD COLUMN put_attempt text,
  ADD COLUMN put_refused boolean NOT NULL DEFAULT false;

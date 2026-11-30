CREATE TABLE migration_ledger (
  legacy_post_id text PRIMARY KEY,
  author_id text NOT NULL,
  created_date timestamptz NOT NULL,
  source_hash text NOT NULL,
  status text NOT NULL,
  new_write_ids jsonb NOT NULL DEFAULT '{}'::jsonb,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

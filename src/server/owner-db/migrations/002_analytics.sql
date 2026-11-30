CREATE TABLE content_events (
  kind text NOT NULL CHECK (kind IN ('post_published', 'post_deleted', 'account_created', 'account_deleted')),
  entity_id text NOT NULL,
  created_at timestamptz NOT NULL,
  occurred_at timestamptz NOT NULL,
  author_id text,
  language text,
  provider text NOT NULL CHECK (provider IN ('x', 'local')),
  PRIMARY KEY (entity_id, created_at, kind),
  CHECK ((kind LIKE 'post_%') = (author_id IS NOT NULL AND language IS NOT NULL))
);
-- statement
CREATE INDEX content_events_kind_created ON content_events (kind, created_at);
-- statement
CREATE TABLE daily_rollups (
  day date PRIMARY KEY,
  posts bigint NOT NULL,
  authors bigint NOT NULL
);
-- statement
CREATE VIEW live_posts AS
  SELECT p.* FROM content_events p WHERE kind = 'post_published' AND NOT EXISTS (
    SELECT 1 FROM content_events d WHERE d.entity_id = p.entity_id
      AND d.created_at = p.created_at AND d.kind = 'post_deleted'
  );
-- statement
CREATE VIEW live_accounts AS
  SELECT a.* FROM content_events a WHERE kind = 'account_created' AND NOT EXISTS (
    SELECT 1 FROM content_events d WHERE d.entity_id = a.entity_id
      AND d.created_at = a.created_at AND d.kind = 'account_deleted'
  );
-- statement
CREATE FUNCTION refresh_daily_rollups(days date[]) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF days IS NULL THEN
    DELETE FROM daily_rollups;
  ELSE
    DELETE FROM daily_rollups WHERE day = ANY(days);
  END IF;
  INSERT INTO daily_rollups (day, posts, authors)
    SELECT (created_at AT TIME ZONE 'UTC')::date, count(*), count(DISTINCT author_id)
    FROM live_posts
    WHERE days IS NULL OR (created_at AT TIME ZONE 'UTC')::date = ANY(days)
    GROUP BY 1;
END
$$;
-- statement
CREATE FUNCTION ingest_content_events(events jsonb) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE
  touched date[];
BEGIN
  PERFORM pg_advisory_xact_lock(1, 2);
  WITH inserted AS (
    INSERT INTO content_events (kind, entity_id, created_at, occurred_at, author_id, language, provider)
    SELECT kind, entity_id, created_at, occurred_at, author_id, language, provider
    FROM jsonb_to_recordset(events) AS e(
      kind text, entity_id text, created_at timestamptz, occurred_at timestamptz,
      author_id text, language text, provider text
    )
    ON CONFLICT DO NOTHING
    RETURNING kind, created_at
  )
  SELECT array_agg(DISTINCT (created_at AT TIME ZONE 'UTC')::date)
    FILTER (WHERE kind IN ('post_published', 'post_deleted')) INTO touched FROM inserted;
  IF touched IS NOT NULL THEN
    PERFORM refresh_daily_rollups(touched);
  END IF;
  RETURN true;
END
$$;
-- statement
CREATE FUNCTION maintain_owner_database(now_ms bigint) RETURNS boolean LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(1, 1);
  PERFORM pg_advisory_xact_lock(1, 2);
  DELETE FROM owner_state WHERE expires_at <= now_ms;
  PERFORM refresh_daily_rollups(NULL);
  RETURN true;
END
$$;

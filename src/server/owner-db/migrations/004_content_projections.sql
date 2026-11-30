ALTER TABLE content_events
  ADD COLUMN stream_key text,
  ADD COLUMN stream_sequence text,
  ADD CONSTRAINT content_events_stream_identity UNIQUE (stream_key, stream_sequence, kind),
  ADD CHECK ((stream_key IS NULL) = (stream_sequence IS NULL));
-- statement
CREATE TABLE posts (
  id text NOT NULL,
  created_at timestamptz NOT NULL,
  author_id text NOT NULL,
  language text NOT NULL,
  provider text NOT NULL,
  published_at timestamptz,
  deleted_at timestamptz,
  PRIMARY KEY (id, created_at)
);
-- statement
CREATE INDEX posts_live_created ON posts (created_at)
  WHERE published_at IS NOT NULL AND deleted_at IS NULL;
-- statement
CREATE TABLE authors (
  id text NOT NULL,
  created_at timestamptz NOT NULL,
  provider text NOT NULL,
  registered_at timestamptz,
  deleted_at timestamptz,
  PRIMARY KEY (id, created_at)
);
-- statement
INSERT INTO posts (id, created_at, author_id, language, provider, published_at, deleted_at)
  SELECT entity_id, created_at, min(author_id), min(language), min(provider),
    min(occurred_at) FILTER (WHERE kind = 'post_published'),
    min(occurred_at) FILTER (WHERE kind = 'post_deleted')
  FROM content_events WHERE kind IN ('post_published', 'post_deleted') GROUP BY entity_id, created_at;
-- statement
INSERT INTO authors (id, created_at, provider, registered_at, deleted_at)
  SELECT entity_id, created_at, min(provider),
    min(occurred_at) FILTER (WHERE kind = 'account_created'),
    min(occurred_at) FILTER (WHERE kind = 'account_deleted')
  FROM content_events WHERE kind IN ('account_created', 'account_deleted') GROUP BY entity_id, created_at;
-- statement
CREATE FUNCTION update_content_projection() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind IN ('post_published', 'post_deleted') THEN
    INSERT INTO posts (id, created_at, author_id, language, provider, published_at, deleted_at)
    VALUES (NEW.entity_id, NEW.created_at, NEW.author_id, NEW.language, NEW.provider,
      CASE WHEN NEW.kind = 'post_published' THEN NEW.occurred_at END,
      CASE WHEN NEW.kind = 'post_deleted' THEN NEW.occurred_at END)
    ON CONFLICT (id, created_at) DO UPDATE SET
      published_at = coalesce(posts.published_at, EXCLUDED.published_at),
      deleted_at = coalesce(posts.deleted_at, EXCLUDED.deleted_at);
  ELSE
    INSERT INTO authors (id, created_at, provider, registered_at, deleted_at)
    VALUES (NEW.entity_id, NEW.created_at, NEW.provider,
      CASE WHEN NEW.kind = 'account_created' THEN NEW.occurred_at END,
      CASE WHEN NEW.kind = 'account_deleted' THEN NEW.occurred_at END)
    ON CONFLICT (id, created_at) DO UPDATE SET
      registered_at = coalesce(authors.registered_at, EXCLUDED.registered_at),
      deleted_at = coalesce(authors.deleted_at, EXCLUDED.deleted_at);
  END IF;
  RETURN NEW;
END
$$;
-- statement
CREATE TRIGGER content_event_projected AFTER INSERT ON content_events
  FOR EACH ROW EXECUTE FUNCTION update_content_projection();
-- statement
CREATE OR REPLACE VIEW live_posts AS
  SELECT 'post_published'::text AS kind, id AS entity_id, created_at,
    published_at AS occurred_at, author_id, language, provider
  FROM posts WHERE published_at IS NOT NULL AND deleted_at IS NULL;
-- statement
CREATE OR REPLACE VIEW live_accounts AS
  SELECT 'account_created'::text AS kind, id AS entity_id, created_at,
    registered_at AS occurred_at, NULL::text AS author_id, NULL::text AS language, provider
  FROM authors WHERE registered_at IS NOT NULL AND deleted_at IS NULL;
-- statement
CREATE OR REPLACE FUNCTION ingest_content_events(events jsonb) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE
  touched date[];
BEGIN
  PERFORM pg_advisory_xact_lock(1, 2);
  WITH inserted AS (
    INSERT INTO content_events (
      kind, entity_id, created_at, occurred_at, author_id, language, provider, stream_key, stream_sequence
    )
    SELECT kind, entity_id, created_at, occurred_at, author_id, language, provider, stream_key, stream_sequence
    FROM jsonb_to_recordset(events) AS e(
      kind text, entity_id text, created_at timestamptz, occurred_at timestamptz,
      author_id text, language text, provider text, stream_key text, stream_sequence text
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

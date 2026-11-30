DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'longtweet_admin') THEN
    CREATE ROLE longtweet_admin NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'longtweet_ingest') THEN
    CREATE ROLE longtweet_ingest NOLOGIN;
  END IF;
END
$$;
-- statement
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
-- statement
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
-- statement
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC;
-- statement
CREATE FUNCTION configure_owner_roles(admin_password text, ingest_password text)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE format('ALTER ROLE longtweet_admin LOGIN PASSWORD %L', admin_password);
  EXECUTE format('ALTER ROLE longtweet_ingest LOGIN PASSWORD %L', ingest_password);
END
$$;
-- statement
CREATE FUNCTION maintain_content_rollups()
RETURNS boolean LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(1, 2);
  PERFORM refresh_daily_rollups(NULL);
  RETURN true;
END
$$;
-- statement
DROP FUNCTION maintain_owner_database(bigint);
-- statement
GRANT USAGE ON SCHEMA public TO longtweet_admin, longtweet_ingest;
-- statement
GRANT SELECT, INSERT, UPDATE, DELETE ON owner_state TO longtweet_admin;
-- statement
GRANT SELECT ON posts, live_posts, live_accounts, daily_rollups TO longtweet_admin;
-- statement
GRANT EXECUTE ON FUNCTION owner_take(text, bigint), owner_apply(jsonb, jsonb, bigint)
  TO longtweet_admin;
-- statement
GRANT SELECT, INSERT ON content_events TO longtweet_ingest;
-- statement
GRANT SELECT, INSERT, UPDATE ON posts, authors TO longtweet_ingest;
-- statement
GRANT SELECT ON live_posts TO longtweet_ingest;
-- statement
GRANT SELECT, INSERT, DELETE ON daily_rollups TO longtweet_ingest;
-- statement
GRANT EXECUTE ON FUNCTION ingest_content_events(jsonb), refresh_daily_rollups(date[]),
  maintain_content_rollups() TO longtweet_ingest;

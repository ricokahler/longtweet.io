CREATE TABLE owner_state (
  key text PRIMARY KEY,
  value jsonb NOT NULL,
  version text NOT NULL,
  expires_at bigint
);
-- statement
CREATE INDEX owner_state_expiry ON owner_state (expires_at) WHERE expires_at IS NOT NULL;
-- statement
CREATE FUNCTION owner_apply(ops jsonb, checks jsonb, now_ms bigint)
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  op jsonb;
  position bigint;
  previous owner_state;
  found_live boolean;
BEGIN
  PERFORM pg_advisory_xact_lock(1, 1);
  FOR op, position IN SELECT value, ordinality - 1 FROM jsonb_array_elements(ops) WITH ORDINALITY LOOP
    SELECT * INTO previous FROM owner_state WHERE key = op->>'key'
      AND (expires_at IS NULL OR expires_at > now_ms);
    found_live := FOUND;
    IF ((op ? 'absent') AND found_live)
       OR ((op ? 'expected') AND (NOT found_live OR previous.value IS DISTINCT FROM op->'expected'))
       OR ((op ? 'ifVersion') AND (NOT found_live OR previous.version IS DISTINCT FROM op->>'ifVersion'))
    THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'op', 'index', position);
    END IF;
  END LOOP;
  FOR op, position IN SELECT value, ordinality - 1 FROM jsonb_array_elements(checks) WITH ORDINALITY LOOP
    IF NOT EXISTS (SELECT 1 FROM owner_state WHERE key = op->>'key' AND value = op->'equals'
      AND (expires_at IS NULL OR expires_at > now_ms))
    THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'condition', 'index', position);
    END IF;
  END LOOP;
  FOR op IN SELECT value FROM jsonb_array_elements(ops) LOOP
    IF op ? 'remove' THEN
      DELETE FROM owner_state WHERE key = op->>'key';
    ELSE
      INSERT INTO owner_state (key, value, version, expires_at)
      VALUES (op->>'key', op->'value', op->>'version', (op->>'expiresAt')::bigint)
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, version = EXCLUDED.version,
        expires_at = EXCLUDED.expires_at;
    END IF;
  END LOOP;
  RETURN '{"ok":true}'::jsonb;
END
$$;
-- statement
CREATE FUNCTION owner_take(entry_key text, now_ms bigint)
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  previous owner_state;
BEGIN
  PERFORM pg_advisory_xact_lock(1, 1);
  DELETE FROM owner_state WHERE key = entry_key RETURNING * INTO previous;
  IF FOUND AND (previous.expires_at IS NULL OR previous.expires_at > now_ms) THEN
    RETURN previous.value;
  END IF;
  RETURN 'null'::jsonb;
END
$$;

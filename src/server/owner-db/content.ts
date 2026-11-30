import type { ContentStats } from '../admin/content';
import { parameter, type DataApi } from './data';

const QUERY = `
WITH today AS (SELECT CAST(:today AS date) AS current_day),
dates AS (
  SELECT generate_series(current_day - 29, current_day, '1 day')::date AS start FROM today
), periods AS (
  SELECT 'weeks' AS kind, generate_series(
    date_trunc('week', current_day::timestamp) - INTERVAL '11 weeks',
    date_trunc('week', current_day::timestamp), '1 week'
  )::date AS start FROM today
  UNION ALL
  SELECT 'months', generate_series(
    date_trunc('month', current_day::timestamp) - INTERVAL '14 months',
    date_trunc('month', current_day::timestamp), '1 month'
  )::date FROM today
), activity AS (
  SELECT b.kind, b.start, count(p.entity_id) AS posts, count(DISTINCT p.author_id) AS authors
  FROM periods b LEFT JOIN live_posts p
  ON p.created_at >= b.start::timestamp AT TIME ZONE 'UTC'
  AND p.created_at < ((b.start + CASE WHEN b.kind = 'weeks' THEN INTERVAL '1 week' ELSE INTERVAL '1 month' END)
    AT TIME ZONE 'UTC')
  GROUP BY b.kind, b.start
), languages AS (
  SELECT language AS tag, count(*) AS posts FROM live_posts GROUP BY language
)
SELECT jsonb_build_object(
  'posts', (SELECT count(*) FROM live_posts),
  'deletions', (SELECT count(*) FROM content_events d WHERE kind = 'post_deleted' AND EXISTS (
    SELECT 1 FROM content_events p WHERE p.kind = 'post_published'
      AND p.entity_id = d.entity_id AND p.created_at = d.created_at
  )),
  'accounts', jsonb_build_object(
    'local', (SELECT count(*) FROM live_accounts WHERE provider = 'local'),
    'x', (SELECT count(*) FROM live_accounts WHERE provider = 'x')
  ),
  'languages', COALESCE((SELECT jsonb_agg(l ORDER BY posts DESC, tag) FROM languages l), '[]'::jsonb),
  'activity', jsonb_build_object(
    'days', (SELECT jsonb_agg(jsonb_build_object(
      'start', d.start, 'posts', COALESCE(r.posts, 0), 'authors', COALESCE(r.authors, 0)
    ) ORDER BY d.start) FROM dates d LEFT JOIN daily_rollups r ON r.day = d.start),
    'weeks', (SELECT jsonb_agg(to_jsonb(a) - 'kind' ORDER BY a.start) FROM activity a WHERE kind = 'weeks'),
    'months', (SELECT jsonb_agg(to_jsonb(a) - 'kind' ORDER BY a.start) FROM activity a WHERE kind = 'months')
  )
)::text`;

export function readPostgresContent(db: Pick<DataApi, 'json'>, now: number): Promise<ContentStats> {
  return db.json(QUERY, [parameter('today', new Date(now).toISOString().slice(0, 10))]);
}

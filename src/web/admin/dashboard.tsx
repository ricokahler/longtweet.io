import type { ComponentChildren } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import type { MigrationRunSummary } from '../../server/owner-db/migration-runs';
import type { ContentStats } from '../../server/admin/content';
import type { Alarm, Cost, Traffic, TrafficRange } from '../../server/admin/metrics';
import { request, type ClientSession } from './api';

const integer = new Intl.NumberFormat('en', { maximumFractionDigits: 0 });
const count = (value: number) => integer.format(value);
const date = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const monthYear = new Intl.DateTimeFormat('en', {
  month: 'short',
  year: 'numeric',
  timeZone: 'UTC',
});
const clock = new Intl.DateTimeFormat('en', {
  hour: 'numeric',
  minute: '2-digit',
  timeZone: 'UTC',
});
const RANGES: Record<TrafficRange, string> = {
  '24h': '24 hours',
  '7d': '7 days',
  '30d': '30 days',
  '15mo': '15 months',
};
const PERIODS = { days: 'Day', weeks: 'Week', months: 'Month' };

function bytes(value: number) {
  if (value < 1024) return `${count(value)} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB'] as const;
  const exponent = Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length);
  return `${(value / 1024 ** exponent).toLocaleString('en', { maximumFractionDigits: 1 })} ${units[exponent - 1]}`;
}

function percent(value: number) {
  return `${value.toLocaleString('en', { maximumFractionDigits: 2 })}%`;
}

interface Point {
  x: number;
  value?: number;
}

function Chart({
  title,
  points,
  left,
  right,
  format = count,
}: {
  title: string;
  points: Point[];
  left: string;
  right: string;
  format?: (n: number) => string;
}) {
  const values = points.flatMap(({ value }) => (value === undefined ? [] : [value]));
  const ceiling = Math.max(1, ...values);
  let segment: { x: number; y: number }[] = [];
  const segments = [segment];
  for (const { x, value } of points) {
    if (value === undefined) {
      if (segment.length) {
        segment = [];
        segments.push(segment);
      }
    } else {
      segment.push({ x: 4 + x * 312, y: 64 - (60 * value) / ceiling });
    }
  }
  return (
    <figure class="admin-chart">
      <figcaption>{title}</figcaption>
      {values.length === 0 ? (
        <p class="admin-note">No data for this period.</p>
      ) : (
        <>
          <div class="admin-chart__scale" aria-hidden="true">
            {format(ceiling)}
          </div>
          <svg
            viewBox="0 0 320 68"
            role="img"
            aria-label={`${title}, ${left} to ${right}. Values are listed below.`}
          >
            <path class="admin-chart__grid" d="M4 4H316M4 34H316M4 64H316" />
            {segments
              .filter((part) => part.length)
              .map((part, index) =>
                part.length === 1 ? (
                  <circle key={index} cx={part[0]?.x} cy={part[0]?.y} r="2" />
                ) : (
                  <polyline key={index} points={part.map(({ x, y }) => `${x},${y}`).join(' ')} />
                ),
              )}
          </svg>
          <div class="admin-chart__labels" aria-hidden="true">
            <span>{left}</span>
            <span>{right}</span>
          </div>
        </>
      )}
    </figure>
  );
}

type Data<T> = { state: 'loading' | 'waking' } | { state: 'error' } | { state: 'loaded'; value: T };

function useData<T>(path: string, session: ClientSession, revision: number) {
  const [data, setData] = useState<Data<T>>({ state: 'loading' });
  useEffect(() => {
    let active = true;
    setData({ state: 'loading' });
    void request<T>(path, session, undefined, () => {
      if (active && (path === 'admin/content' || path === 'admin/migration'))
        setData({ state: 'waking' });
    }).then(
      (value) => {
        if (active) setData({ state: 'loaded', value });
      },
      () => {
        if (active) setData({ state: 'error' });
      },
    );
    return () => {
      active = false;
    };
  }, [path, session, revision]);
  return data;
}

function Panel<T>({
  heading,
  data,
  children,
}: {
  heading: string;
  data: Data<T>;
  children: (value: T) => ComponentChildren;
}) {
  return (
    <section class="admin-section">
      <h2>{heading}</h2>
      {data.state === 'waking' && (
        <p class="admin-note" role="status">
          Waking the database…
        </p>
      )}
      {data.state === 'loading' && (
        <p class="admin-note" role="status">
          Loading…
        </p>
      )}
      {data.state === 'error' && (
        <p role="status">Could not load {heading.toLowerCase()}. Use Refresh to try again.</p>
      )}
      {data.state === 'loaded' && children(data.value)}
    </section>
  );
}

function DataTable({
  summary,
  columns,
  rows,
}: {
  summary: string;
  columns: string[];
  rows: { key: string | number; cells: string[] }[];
}) {
  return (
    <details class="admin-details">
      <summary>{summary}</summary>
      <div class="admin-table-wrap" tabindex={0} role="region" aria-label={summary}>
        <table class="admin-table" aria-label={summary}>
          <thead>
            <tr>
              {columns.map((name) => (
                <th scope="col" key={name}>
                  {name}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map(({ key, cells }) => (
              <tr key={key}>
                {cells.map((value, index) =>
                  index === 0 ? (
                    <th scope="row" key={index}>
                      {value}
                    </th>
                  ) : (
                    <td key={index}>{value}</td>
                  ),
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

function Content({ stats }: { stats: ContentStats }) {
  const [period, setPeriod] = useState<keyof typeof PERIODS>('days');
  const activity = stats.activity[period];
  const label = (start: string) => (period === 'months' ? monthYear : date).format(new Date(start));
  const left = activity[0] ? label(activity[0].start) : '';
  const last = activity.at(-1);
  const right = last ? label(last.start) : '';
  const points = (field: 'posts' | 'authors') =>
    activity.map((row, index) => ({
      x: index / Math.max(1, activity.length - 1),
      value: row[field],
    }));
  return (
    <>
      <dl class="admin-totals">
        <div>
          <dt>Published posts</dt>
          <dd>{count(stats.posts)}</dd>
        </div>
        <div>
          <dt>Deleted posts</dt>
          <dd>{count(stats.deletions)}</dd>
        </div>
        <div>
          <dt>X accounts</dt>
          <dd>{count(stats.accounts.x)}</dd>
        </div>
        <div>
          <dt>Local accounts</dt>
          <dd>{count(stats.accounts.local)}</dd>
        </div>
      </dl>
      <label class="admin-select">
        Group activity by
        <select
          value={period}
          onChange={(event) => setPeriod(event.currentTarget.value as keyof typeof PERIODS)}
        >
          {Object.entries(PERIODS).map(([value, name]) => (
            <option key={value} value={value}>
              {name}
            </option>
          ))}
        </select>
      </label>
      <p class="admin-note">
        Currently published posts and distinct authors, grouped by publication date in UTC.
      </p>
      <Chart title="Posts" points={points('posts')} left={left} right={right} />
      <Chart title="Active authors" points={points('authors')} left={left} right={right} />
      <DataTable
        summary="View activity data"
        columns={['Period starts (UTC)', 'Posts', 'Authors']}
        rows={activity.map((row) => ({
          key: row.start,
          cells: [row.start, count(row.posts), count(row.authors)],
        }))}
      />
      <h3>Post languages</h3>
      {stats.languages.length === 0 ? (
        <p class="admin-note">No published posts.</p>
      ) : (
        <dl class="admin-list">
          {stats.languages.map(({ tag, posts }) => (
            <div key={tag}>
              <dt>{tag}</dt>
              <dd>{count(posts)}</dd>
            </div>
          ))}
        </dl>
      )}
    </>
  );
}

const TRAFFIC_SERIES = [
  { metric: 'requests', title: 'Requests', format: count },
  { metric: 'bytes', title: 'Bytes downloaded', format: bytes },
  { metric: 'errors4xx', title: '4xx error rate', format: percent },
  { metric: 'errors5xx', title: '5xx error rate', format: percent },
] as const;

function TrafficCharts({ traffic, range }: { traffic: Traffic; range: TrafficRange }) {
  const axis = range === '24h' ? clock : range === '15mo' ? monthYear : date;
  const left = axis.format(traffic.start);
  const right = axis.format(traffic.end);
  const points = traffic.points;
  const rows = points.map((point) => ({
    key: point.time,
    cells: [
      new Date(point.time).toISOString().slice(0, 16).replace('T', ' '),
      ...TRAFFIC_SERIES.map(({ metric, format }) => {
        const value = point[metric];
        return value === undefined ? 'Unavailable' : format(value);
      }),
    ],
  }));
  return (
    <>
      <p class="admin-note">
        Distribution totals in UTC. Error rates are CloudWatch averages per interval.
      </p>
      {TRAFFIC_SERIES.map(({ metric, title, format }) => {
        const values: Point[] = [];
        let previous: number | undefined;
        for (const point of points) {
          const x = (point.time - traffic.start) / (traffic.end - traffic.start);
          if (previous !== undefined && point.time - previous > traffic.period) values.push({ x });
          values.push({ x, value: point[metric] });
          previous = point.time;
        }
        return (
          <Chart
            key={metric}
            title={title}
            points={values}
            left={left}
            right={right}
            format={format}
          />
        );
      })}
      {!!rows.length && (
        <DataTable
          summary="View traffic data"
          columns={['Time (UTC)', ...TRAFFIC_SERIES.map(({ title }) => title)]}
          rows={rows}
        />
      )}
    </>
  );
}

function CostDetails({ cost }: { cost: Cost | null }) {
  if (!cost) return <p class="admin-note">Cost Explorer is off for this stage.</p>;
  if (cost.services.length === 0)
    return <p class="admin-note">No billed usage for this stage this month.</p>;
  return (
    <>
      <p class="admin-note">
        Month to date from {cost.start} (UTC), based on usage tagged to this stage.
      </p>
      <dl class="admin-list">
        {cost.services.map(({ service, amount, unit }) => (
          <div key={`${service}:${unit}`}>
            <dt>{service}</dt>
            <dd>
              {new Intl.NumberFormat('en', {
                style: 'currency',
                currency: unit,
                maximumFractionDigits: 4,
              }).format(amount)}
            </dd>
          </div>
        ))}
      </dl>
    </>
  );
}

function Health({ alarms }: { alarms: Alarm[] | null }) {
  if (alarms === null) return <p class="admin-note">CloudWatch alarms are unavailable locally.</p>;
  if (alarms.length === 0) return <p class="admin-note">No alarms for this stage.</p>;
  return (
    <dl class="admin-list">
      {alarms.map(({ name, state, updatedAt }) => (
        <div key={name}>
          <dt>{name}</dt>
          <dd>
            {state.toLowerCase().replaceAll('_', ' ')}
            {updatedAt && (
              <small>
                {date.format(new Date(updatedAt))} {clock.format(new Date(updatedAt))} UTC
              </small>
            )}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function MigrationRuns({ runs }: { runs: MigrationRunSummary[] }) {
  if (!runs.length) return <p class="admin-note">No migration runs recorded.</p>;
  return (
    <ul class="admin-migration-runs">
      {runs.map((run) => (
        <li key={run.id}>
          <details class="admin-details">
            <summary>
              {run.mode} · {run.status}
              {run.mismatch ? ' · Count mismatch' : ''} ·{' '}
              <time dateTime={run.startedAt}>{new Date(run.startedAt).toLocaleString()}</time>
            </summary>
            <p>
              {run.id} · {run.operator}
            </p>
            {(run.status === 'running' || run.status === 'interrupted') && (
              <p class="admin-note">Last finalized counts. Writes in progress may be missing.</p>
            )}
            <dl class="admin-list">
              <dt>Expected</dt>
              <dd>{run.expected}</dd>
              <dt>
                {run.mode === 'rollback'
                  ? 'Restored'
                  : run.mode === 'dry-run'
                    ? 'Planned changes'
                    : 'Imported'}
              </dt>
              <dd>{run.imported}</dd>
              <dt>Skipped</dt>
              <dd>{run.skipped}</dd>
              <dt>Failed</dt>
              <dd>{run.failed}</dd>
              <dt>Uncertain</dt>
              <dd>{run.uncertain}</dd>
              {run.dynamodb !== null && (
                <>
                  <dt>DynamoDB posts</dt>
                  <dd>{run.dynamodb}</dd>
                </>
              )}
              {run.s3 !== null && (
                <>
                  <dt>S3 post pages</dt>
                  <dd>{run.s3}</dd>
                </>
              )}
              {run.finishedAt && (
                <>
                  <dt>Finished</dt>
                  <dd>
                    <time dateTime={run.finishedAt}>
                      {new Date(run.finishedAt).toLocaleString()}
                    </time>
                  </dd>
                </>
              )}
            </dl>
          </details>
        </li>
      ))}
    </ul>
  );
}

export function Dashboard({ session }: { session: ClientSession }) {
  const [range, setRange] = useState<TrafficRange>('24h');
  const [revision, refresh] = useState(0);
  const content = useData<ContentStats>('admin/content', session, revision);
  const migration = useData<MigrationRunSummary[]>('admin/migration', session, revision);
  const traffic = useData<Traffic | null>(`admin/traffic/${range}`, session, revision);
  const cost = useData<Cost | null>('admin/cost', session, revision);
  const health = useData<Alarm[] | null>('admin/health', session, revision);
  return (
    <div class="admin-dashboard">
      <button class="btn btn--secondary" type="button" onClick={() => refresh((n) => n + 1)}>
        Refresh data
      </button>
      <Panel heading="Content" data={content}>
        {(stats) => <Content stats={stats} />}
      </Panel>
      <section class="admin-section">
        <h2>Traffic</h2>
        <label class="admin-select">
          Time range
          <select
            value={range}
            onChange={(event) => setRange(event.currentTarget.value as TrafficRange)}
          >
            {Object.entries(RANGES).map(([value, name]) => (
              <option key={value} value={value}>
                {name}
              </option>
            ))}
          </select>
        </label>
        {traffic.state === 'loading' && (
          <p class="admin-note" role="status">
            Loading…
          </p>
        )}
        {traffic.state === 'error' && (
          <p role="status">Could not load traffic. Use Refresh to try again.</p>
        )}
        {traffic.state === 'loaded' &&
          (traffic.value ? (
            <TrafficCharts traffic={traffic.value} range={range} />
          ) : (
            <p class="admin-note">CloudFront metrics are unavailable locally.</p>
          ))}
      </section>
      <Panel heading="Cost" data={cost}>
        {(value) => <CostDetails cost={value} />}
      </Panel>
      <Panel heading="Migration" data={migration}>
        {(runs) => <MigrationRuns runs={runs} />}
      </Panel>
      <Panel heading="Health" data={health}>
        {(alarms) => <Health alarms={alarms} />}
      </Panel>
    </div>
  );
}

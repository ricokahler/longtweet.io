import {
  CloudWatchClient,
  DescribeAlarmsCommand,
  GetMetricDataCommand,
  type MetricDataQuery,
} from '@aws-sdk/client-cloudwatch';
import { CostExplorerClient, GetCostAndUsageCommand } from '@aws-sdk/client-cost-explorer';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const WINDOWS = {
  '24h': { duration: DAY, period: HOUR },
  '7d': { duration: 7 * DAY, period: 6 * HOUR },
  '30d': { duration: 30 * DAY, period: DAY },
  '15mo': { duration: 455 * DAY, period: 7 * DAY },
};

export type TrafficRange = keyof typeof WINDOWS;

const METRICS = {
  requests: { name: 'Requests', stat: 'Sum' },
  bytes: { name: 'BytesDownloaded', stat: 'Sum' },
  errors4xx: { name: '4xxErrorRate', stat: 'Average' },
  errors5xx: { name: '5xxErrorRate', stat: 'Average' },
};
type Metric = keyof typeof METRICS;

export type TrafficPoint = { time: number } & Partial<Record<Metric, number>>;
export interface Traffic {
  start: number;
  end: number;
  period: number;
  points: TrafficPoint[];
}

export interface Cost {
  start: string;
  end: string;
  services: { service: string; amount: number; unit: string }[];
}

export interface Alarm {
  name: string;
  state: string;
  updatedAt: string | null;
}

export interface AdminMetrics {
  traffic(range: TrafficRange): Promise<Traffic | null>;
  cost(): Promise<Cost | null>;
  health(): Promise<Alarm[]>;
}

const isMetric = (id: string | undefined): id is Metric =>
  id !== undefined && Object.hasOwn(METRICS, id);
const dayString = (time: number) => new Date(time).toISOString().slice(0, 10);

/** Shares both cached results and in-flight reads within one Lambda instance. */
function cache<K, V>(ttl: number, now: () => number, load: (key: K) => Promise<V>) {
  const entries = new Map<K, { expires: number; value: Promise<V> }>();
  return (key: K): Promise<V> => {
    const current = entries.get(key);
    if (current && current.expires > now()) return current.value;
    const entry = { expires: Infinity, value: load(key) };
    entries.set(key, entry);
    void entry.value.then(
      () => {
        entry.expires = now() + ttl;
      },
      () => {
        if (entries.get(key) === entry) entries.delete(key);
      },
    );
    return entry.value;
  };
}

interface MetricsOptions {
  stage: string;
  distributionId?: string;
  billingViewArn?: string;
  now?: () => number;
  cloudWatch?: CloudWatchClient;
  costExplorer?: CostExplorerClient;
}

export function createAdminMetrics({
  stage,
  distributionId,
  billingViewArn,
  now = Date.now,
  cloudWatch = new CloudWatchClient({ region: 'us-east-1' }),
  costExplorer,
}: MetricsOptions): AdminMetrics {
  const alarmPrefix = `LongTweet-${stage}-`;
  const billing = billingViewArn
    ? (costExplorer ?? new CostExplorerClient({ region: 'us-east-1' }))
    : null;

  const traffic = cache(5 * MINUTE, now, async (range: TrafficRange): Promise<Traffic | null> => {
    if (!distributionId) return null;
    const { duration, period } = WINDOWS[range];
    const end = Math.floor(now() / HOUR) * HOUR + HOUR;
    const start = end - duration;
    const queries: MetricDataQuery[] = Object.entries(METRICS).map(([id, { name, stat }]) => ({
      Id: id,
      MetricStat: {
        Metric: {
          Namespace: 'AWS/CloudFront',
          MetricName: name,
          Dimensions: [
            { Name: 'DistributionId', Value: distributionId },
            { Name: 'Region', Value: 'Global' },
          ],
        },
        Period: period / 1000,
        Stat: stat,
      },
      ReturnData: true,
    }));
    const points = new Map<number, TrafficPoint>();
    let next: string | undefined;
    do {
      const page = await cloudWatch.send(
        new GetMetricDataCommand({
          MetricDataQueries: queries,
          StartTime: new Date(start),
          EndTime: new Date(end),
          ScanBy: 'TimestampAscending',
          NextToken: next,
        }),
      );
      for (const result of page.MetricDataResults ?? []) {
        const id = result.Id;
        if (!isMetric(id)) continue;
        if (
          result.StatusCode !== 'Complete' &&
          !(result.StatusCode === 'PartialData' && page.NextToken)
        ) {
          throw new Error('CloudWatch returned incomplete traffic metrics');
        }
        for (const [index, timestamp] of (result.Timestamps ?? []).entries()) {
          const time = timestamp.getTime();
          const value = result.Values?.[index];
          if (value === undefined) continue;
          const point = points.get(time) ?? { time };
          point[id] = value;
          points.set(time, point);
        }
      }
      next = page.NextToken;
    } while (next);
    return { start, end, period, points: [...points.values()].sort((a, b) => a.time - b.time) };
  });

  // The month keys the cache so a result from the last night of a month
  // cannot linger into the next one.
  const monthCost = cache(6 * HOUR, now, async (start: string): Promise<Cost | null> => {
    if (!billing || !billingViewArn) return null;
    const end = dayString(now() + DAY);
    const services = new Map<string, Cost['services'][number]>();
    let next: string | undefined;
    do {
      const page = await billing.send(
        new GetCostAndUsageCommand({
          BillingViewArn: billingViewArn,
          Filter: { Tags: { Key: 'longtweet:stage', Values: [stage] } },
          TimePeriod: { Start: start, End: end },
          Granularity: 'MONTHLY',
          GroupBy: [{ Type: 'DIMENSION', Key: 'SERVICE' }],
          Metrics: ['UnblendedCost'],
          NextPageToken: next,
        }),
      );
      for (const period of page.ResultsByTime ?? []) {
        for (const group of period.Groups ?? []) {
          const service = group.Keys?.[0];
          const cost = group.Metrics?.UnblendedCost;
          const amount = Number(cost?.Amount);
          if (!service || !cost?.Unit || !Number.isFinite(amount)) continue;
          const key = JSON.stringify([service, cost.Unit]);
          const previous = services.get(key)?.amount ?? 0;
          services.set(key, { service, unit: cost.Unit, amount: previous + amount });
        }
      }
      next = page.NextPageToken;
    } while (next);
    return { start, end, services: [...services.values()].sort((a, b) => b.amount - a.amount) };
  });

  async function health() {
    const alarms: Alarm[] = [];
    let next: string | undefined;
    do {
      const page = await cloudWatch.send(
        new DescribeAlarmsCommand({
          AlarmNamePrefix: alarmPrefix,
          AlarmTypes: ['MetricAlarm'],
          NextToken: next,
        }),
      );
      for (const alarm of page.MetricAlarms ?? []) {
        if (!alarm.AlarmName?.startsWith(alarmPrefix) || !alarm.StateValue) continue;
        alarms.push({
          name: alarm.AlarmName.slice(alarmPrefix.length),
          state: alarm.StateValue,
          updatedAt: alarm.StateUpdatedTimestamp?.toISOString() ?? null,
        });
      }
      next = page.NextToken;
    } while (next);
    return alarms.sort((a, b) => a.name.localeCompare(b.name));
  }

  return {
    traffic,
    cost: () => monthCost(dayString(now()).slice(0, 7) + '-01'),
    health,
  };
}

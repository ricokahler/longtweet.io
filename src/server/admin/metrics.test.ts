import {
  CloudWatchClient,
  DescribeAlarmsCommand,
  GetMetricDataCommand,
} from '@aws-sdk/client-cloudwatch';
import { CostExplorerClient, GetCostAndUsageCommand } from '@aws-sdk/client-cost-explorer';
import { mockClient } from 'aws-sdk-client-mock';
import { expect, it } from 'vitest';
import { createAdminMetrics } from './metrics';

it('reads and caches all distribution ranges independently', async () => {
  const cloudWatch = new CloudWatchClient({ region: 'us-east-1' });
  const mock = mockClient(cloudWatch);
  let time = Date.parse('2026-11-15T12:00:00Z');
  mock.on(GetMetricDataCommand).callsFake((input: GetMetricDataCommand['input']) => ({
    MetricDataResults: [
      { Id: 'requests', StatusCode: 'Complete', Values: [12], Timestamps: [input.StartTime] },
    ],
  }));
  const metrics = createAdminMetrics({
    stage: 'staging',
    distributionId: 'EEXAMPLE',
    cloudWatch,
    now: () => time,
  });
  const day = 86_400_000;
  for (const [range, duration] of [
    ['24h', 1],
    ['7d', 7],
    ['30d', 30],
    ['15mo', 455],
  ] as const) {
    const [value, same] = await Promise.all([metrics.traffic(range), metrics.traffic(range)]);
    expect(value).toEqual(same);
    expect(value?.points[0]?.requests).toBe(12);
    expect((value?.end ?? 0) - (value?.start ?? 0)).toBe(duration * day);
  }
  const calls = mock.commandCalls(GetMetricDataCommand);
  expect(calls).toHaveLength(4);
  const query = calls[0]?.args[0].input.MetricDataQueries;
  expect(query?.map((value) => value.MetricStat?.Metric?.MetricName)).toEqual([
    'Requests',
    'BytesDownloaded',
    '4xxErrorRate',
    '5xxErrorRate',
  ]);
  for (const value of query ?? []) {
    expect(value.MetricStat?.Metric).toMatchObject({
      Namespace: 'AWS/CloudFront',
      Dimensions: [
        { Name: 'DistributionId', Value: 'EEXAMPLE' },
        { Name: 'Region', Value: 'Global' },
      ],
    });
  }
  time += 5 * 60_000;
  await metrics.traffic('24h');
  expect(mock.commandCalls(GetMetricDataCommand)).toHaveLength(5);
});

it('pages stage alarms and groups billing by service with a separate six-hour cache', async () => {
  const cloudWatch = new CloudWatchClient({ region: 'us-east-1' });
  const costExplorer = new CostExplorerClient({ region: 'us-east-1' });
  const watch = mockClient(cloudWatch);
  const cost = mockClient(costExplorer);
  let time = Date.parse('2026-11-15T12:00:00Z');
  watch.on(DescribeAlarmsCommand, { NextToken: 'second' }).resolves({
    MetricAlarms: [{ AlarmName: 'LongTweet-staging-a', StateValue: 'ALARM' }],
  });
  watch.on(DescribeAlarmsCommand, { NextToken: undefined }).resolves({
    MetricAlarms: [
      { AlarmName: 'LongTweet-production-a', StateValue: 'OK' },
      { AlarmName: 'LongTweet-staging-b', StateValue: 'OK' },
    ],
    NextToken: 'second',
  });
  cost.on(GetCostAndUsageCommand).resolves({
    ResultsByTime: [
      {
        Groups: [
          { Keys: ['AWS Lambda'], Metrics: { UnblendedCost: { Amount: '0.10', Unit: 'USD' } } },
        ],
      },
    ],
  });
  const options = { stage: 'staging', cloudWatch, costExplorer, now: () => time };
  const billingViewArn = 'arn:aws:billing::123456789012:billingview/example';
  expect(await createAdminMetrics(options).cost()).toBeNull();
  expect(cost.calls()).toHaveLength(0);

  const metrics = createAdminMetrics({ ...options, billingViewArn });
  expect(await metrics.health()).toEqual([
    { name: 'a', state: 'ALARM', updatedAt: null },
    { name: 'b', state: 'OK', updatedAt: null },
  ]);
  expect(
    watch
      .commandCalls(DescribeAlarmsCommand)
      .every((call) => call.args[0].input.AlarmNamePrefix === 'LongTweet-staging-'),
  ).toBe(true);
  expect(await metrics.cost()).toMatchObject({
    start: '2026-11-01',
    services: [{ service: 'AWS Lambda', amount: 0.1, unit: 'USD' }],
  });
  expect(cost.commandCalls(GetCostAndUsageCommand)[0]?.args[0].input).toMatchObject({
    BillingViewArn: billingViewArn,
    Filter: { Tags: { Key: 'longtweet:stage', Values: ['staging'] } },
    GroupBy: [{ Key: 'SERVICE', Type: 'DIMENSION' }],
  });
  time += 6 * 60 * 60_000 - 1;
  await metrics.cost();
  expect(cost.calls()).toHaveLength(1);
  time++;
  await metrics.cost();
  expect(cost.calls()).toHaveLength(2);
});

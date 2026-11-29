import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { App, Duration, Stack } from 'aws-cdk-lib';
import { Annotations, Match, Template } from 'aws-cdk-lib/assertions';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEPLOY_REGION, stackName, stageConfig } from '../config';
import { LongTweetStack } from '../lib/longtweet-stack';
import {
  DYNAMODB_OPERATIONS,
  Monitoring,
  type MonitoringProps,
  monitorStack,
  RUNBOOK_URL,
} from '../lib/monitoring';

/** The parts of a synthesized AWS::CloudWatch::Alarm the tests read. */
interface AlarmMetric {
  Id: string;
  Expression?: string;
  MetricStat?: {
    Stat: string;
    Metric: {
      Namespace: string;
      MetricName: string;
      Dimensions?: { Name: string; Value: unknown }[];
    };
  };
}
interface AlarmProps {
  AlarmName: string;
  AlarmDescription: string;
  TreatMissingData: string;
  AlarmActions: unknown[];
  OKActions: unknown[];
  Threshold: number;
  EvaluationPeriods: number;
  DatapointsToAlarm?: number;
  Metrics: AlarmMetric[];
}

/** Stand-ins for the app stack's resources, shaped like the real ones. */
function standIns(stack: Stack) {
  const logGroup = new logs.LogGroup(stack, 'FnLogs', { retention: logs.RetentionDays.ONE_MONTH });
  const fn = new lambda.Function(stack, 'Fn', {
    runtime: lambda.Runtime.NODEJS_24_X,
    architecture: lambda.Architecture.ARM_64,
    handler: 'index.handler',
    code: lambda.Code.fromInline('exports.handler = async () => ({ statusCode: 200 })'),
    timeout: Duration.seconds(10),
    logGroup,
  });
  const api = new apigwv2.HttpApi(stack, 'Api', {
    defaultIntegration: new HttpLambdaIntegration('Integration', fn),
  });
  const table = new dynamodb.Table(stack, 'Table', {
    partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
  });
  const bucket = new s3.Bucket(stack, 'Bucket', { versioned: true });
  const distribution = new cloudfront.Distribution(stack, 'Distribution', {
    defaultBehavior: { origin: origins.S3BucketOrigin.withOriginAccessControl(bucket) },
  });
  return { fn, api, table, bucket, distribution, logGroup };
}

function synth(
  overrides: Partial<MonitoringProps> = {},
  /** null builds an environment-agnostic stack. */
  region: string | null = 'us-east-1',
) {
  const app = new App();
  const stack = new Stack(app, 'LongTweet-test', {
    env: region ? { account: '111111111111', region } : undefined,
  });
  const resources = standIns(stack);
  const monitoring = new Monitoring(stack, 'Monitoring', {
    stage: 'test',
    ...resources,
    alarmEmail: 'ops@example.com',
    monthlyBudgetUsd: 25,
    ...overrides,
  });
  return { stack, monitoring, template: Template.fromStack(stack) };
}

/** The Properties of the one resource of a type (optionally matching props). */
function onlyProps<T>(template: Template, type: string, props?: Record<string, unknown>): T {
  const values = Object.values(
    template.findResources(type, props ? { Properties: props } : undefined),
  ) as { Properties: T }[];
  expect(values, type).toHaveLength(1);
  const [first] = values;
  if (!first) throw new Error(`no ${type}`);
  return first.Properties;
}

function alarmByName(template: Template, name: string): AlarmProps {
  return onlyProps<AlarmProps>(template, 'AWS::CloudWatch::Alarm', { AlarmName: name });
}

function metricStats(alarm: AlarmProps) {
  return alarm.Metrics.flatMap((m) => (m.MetricStat ? [m.MetricStat] : []));
}

function dashboardBody(template: Template): string {
  const props = onlyProps<{ DashboardName: string; DashboardBody: unknown }>(
    template,
    'AWS::CloudWatch::Dashboard',
  );
  return JSON.stringify(props.DashboardBody);
}

const ALARM_IDS = [
  'lambda-errors',
  'lambda-throttles',
  'lambda-duration-near-timeout',
  'api-5xx-rate',
  'api-p95-latency',
  'cloudfront-5xx-rate',
  'dynamodb-throttles',
  'dynamodb-system-errors',
];

describe('Monitoring', () => {
  it('creates one alarm per signal, each with a reason, a runbook link and SNS actions', () => {
    const { template, monitoring } = synth();
    template.resourceCountIs('AWS::CloudWatch::Alarm', ALARM_IDS.length);
    expect(Object.keys(monitoring.alarms).sort()).toEqual([...ALARM_IDS].sort());
    const topicRef = [{ Ref: expect.stringMatching(/AlarmTopic/) as unknown }];
    for (const id of ALARM_IDS) {
      const alarm = alarmByName(template, `LongTweet-test-${id}`);
      expect(alarm.AlarmDescription).toContain(`${RUNBOOK_URL}#${id}`);
      // Title plus a written reason, not just a name.
      expect(alarm.AlarmDescription.length).toBeGreaterThan(120);
      expect(alarm.TreatMissingData).toBe('notBreaching');
      expect(alarm.AlarmActions).toEqual(topicRef);
      expect(alarm.OKActions).toEqual(topicRef);
    }
  });

  it('sets the Lambda thresholds: errors, throttles, p95 at 80% of the timeout', () => {
    const { template } = synth();
    expect(alarmByName(template, 'LongTweet-test-lambda-errors')).toMatchObject({
      Namespace: 'AWS/Lambda',
      MetricName: 'Errors',
      Statistic: 'Sum',
      Period: 300,
      Threshold: 3,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      EvaluationPeriods: 1,
    });
    expect(alarmByName(template, 'LongTweet-test-lambda-throttles')).toMatchObject({
      MetricName: 'Throttles',
      Threshold: 1,
    });
    // The stand-in has a 10 s timeout, read from the function itself.
    expect(alarmByName(template, 'LongTweet-test-lambda-duration-near-timeout')).toMatchObject({
      MetricName: 'Duration',
      ExtendedStatistic: 'p95',
      Threshold: 8000,
      EvaluationPeriods: 3,
      DatapointsToAlarm: 3,
    });
  });

  it('uses an explicit timeout when given one', () => {
    const { template } = synth({ fnTimeout: Duration.seconds(29) });
    const alarm = alarmByName(template, 'LongTweet-test-lambda-duration-near-timeout');
    expect(alarm.Threshold).toBe(23200);
  });

  it('alarms on the API 5xx rate with a request floor, and on p95 latency', () => {
    const { template } = synth();
    const rate = alarmByName(template, 'LongTweet-test-api-5xx-rate');
    expect(rate).toMatchObject({ Threshold: 5, EvaluationPeriods: 3, DatapointsToAlarm: 2 });
    expect(rate.Metrics.find((m) => m.Expression)?.Expression).toBe(
      'IF(requests >= 20, 100 * FILL(errors, 0) / requests, 0)',
    );
    const stats = metricStats(rate).map((m) => `${m.Metric.MetricName}:${m.Stat}`);
    // Count keeps the HTTP API construct's SampleCount statistic.
    expect(stats.sort()).toEqual(['5xx:Sum', 'Count:SampleCount']);
    for (const m of metricStats(rate)) expect(m.Metric.Namespace).toBe('AWS/ApiGateway');

    expect(alarmByName(template, 'LongTweet-test-api-p95-latency')).toMatchObject({
      Namespace: 'AWS/ApiGateway',
      MetricName: 'Latency',
      ExtendedStatistic: 'p95',
      Threshold: 2000,
    });
  });

  it('reads CloudFront metrics with the Region=Global dimension, in the us-east-1 stack', () => {
    const { template } = synth();
    const alarm = alarmByName(template, 'LongTweet-test-cloudfront-5xx-rate');
    expect(alarm.Threshold).toBe(2);
    const stats = metricStats(alarm);
    expect(stats).toHaveLength(2);
    for (const m of stats) {
      expect(m.Metric.Namespace).toBe('AWS/CloudFront');
      expect(m.Metric.Dimensions).toEqual(
        expect.arrayContaining([
          { Name: 'Region', Value: 'Global' },
          { Name: 'DistributionId', Value: expect.anything() as unknown },
        ]),
      );
    }
  });

  it('refuses a region where CloudFront alarms could never fire', () => {
    expect(() => synth({}, 'eu-west-1')).toThrow(/us-east-1/);
  });

  it('warns, but synthesizes, when the stack has no explicit region', () => {
    const { stack } = synth({}, null);
    Annotations.fromStack(stack).hasWarning(
      '*',
      Match.stringLikeRegexp('CloudFront metrics exist only in us-east-1'),
    );
  });

  it('alarms on DynamoDB throttles (1 of 2 periods, for late data) and system errors', () => {
    const { template } = synth();
    const throttles = alarmByName(template, 'LongTweet-test-dynamodb-throttles');
    expect(throttles).toMatchObject({ EvaluationPeriods: 2, DatapointsToAlarm: 1, Threshold: 1 });
    expect(
      metricStats(throttles)
        .map((m) => m.Metric.MetricName)
        .sort(),
    ).toEqual(['ReadThrottleEvents', 'WriteThrottleEvents']);

    const errors = alarmByName(template, 'LongTweet-test-dynamodb-system-errors');
    const errorStats = metricStats(errors);
    expect(errorStats).toHaveLength(DYNAMODB_OPERATIONS.length);
    for (const m of errorStats) expect(m.Metric.MetricName).toBe('SystemErrors');
    const operations = errorStats.map(
      (m) => m.Metric.Dimensions?.find((d) => d.Name === 'Operation')?.Value,
    );
    expect(operations.sort()).toEqual(['DeleteItem', 'GetItem', 'PutItem', 'Query', 'UpdateItem']);
  });

  it('subscribes the alarm email to one topic that only accepts TLS', () => {
    const { template } = synth();
    template.resourceCountIs('AWS::SNS::Topic', 1);
    template.hasResourceProperties('AWS::SNS::Subscription', {
      Protocol: 'email',
      Endpoint: 'ops@example.com',
    });
    template.hasResourceProperties('AWS::SNS::TopicPolicy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: 'Deny',
            Condition: { Bool: { 'aws:SecureTransport': 'false' } },
          }),
          Match.objectLike({
            Sid: 'AllowCloudWatchAlarms',
            Principal: { Service: 'cloudwatch.amazonaws.com' },
          }),
          Match.objectLike({
            Sid: 'AllowBudgets',
            Principal: { Service: 'budgets.amazonaws.com' },
          }),
        ]),
      },
    });
  });

  it('creates no subscription when alarmEmail is unset', () => {
    const { template } = synth({ alarmEmail: undefined });
    template.resourceCountIs('AWS::SNS::Topic', 1);
    template.resourceCountIs('AWS::SNS::Subscription', 0);
  });

  it('creates a monthly cost budget with alerts at 80% actual, 100% forecast and 100% actual', () => {
    const { template } = synth();
    const notification = (type: string, threshold: number) =>
      Match.objectLike({
        Notification: {
          NotificationType: type,
          ComparisonOperator: 'GREATER_THAN',
          Threshold: threshold,
          ThresholdType: 'PERCENTAGE',
        },
      });
    template.hasResourceProperties('AWS::Budgets::Budget', {
      Budget: {
        BudgetName: 'LongTweet-test-monthly-cost',
        BudgetType: 'COST',
        TimeUnit: 'MONTHLY',
        BudgetLimit: { Amount: 25, Unit: 'USD' },
      },
      NotificationsWithSubscribers: [
        notification('ACTUAL', 80),
        notification('FORECASTED', 100),
        notification('ACTUAL', 100),
      ],
    });
    const budget = onlyProps<{ NotificationsWithSubscribers: { Subscribers: unknown }[] }>(
      template,
      'AWS::Budgets::Budget',
    );
    for (const n of budget.NotificationsWithSubscribers) {
      expect(n.Subscribers).toEqual([
        {
          SubscriptionType: 'SNS',
          Address: { Ref: expect.stringMatching(/AlarmTopic/) as unknown },
        },
      ]);
    }
  });

  it('creates no budget when monthlyBudgetUsd is unset', () => {
    const { template } = synth({ monthlyBudgetUsd: undefined });
    template.resourceCountIs('AWS::Budgets::Budget', 0);
  });

  it('counts publishes from the Lambda log line, without app code', () => {
    const { template } = synth();
    template.hasResourceProperties('AWS::Logs::MetricFilter', {
      LogGroupName: { Ref: Match.stringLikeRegexp('FnLogs') },
      FilterPattern: '{ ($.msg = "request") && ($.route = "POST /api/posts") && ($.status = 201) }',
      MetricTransformations: [
        {
          MetricNamespace: 'LongTweet/test',
          MetricName: 'Publishes',
          MetricValue: '1',
          Unit: 'Count',
        },
      ],
    });
  });

  it('builds a dashboard with read and write golden signals', () => {
    const { template } = synth();
    const props = onlyProps<{ DashboardName: string }>(template, 'AWS::CloudWatch::Dashboard');
    expect(props.DashboardName).toBe('LongTweet-test');
    const body = dashboardBody(template);
    for (const text of [
      'Reads: CloudFront requests',
      'Reads: bytes downloaded',
      'Reads: error rate',
      'Reads: cache hit rate',
      'Writes: publishes per hour',
      'Writes: Lambda duration',
      'Writes: Lambda invocations and errors',
      'Writes: API requests, 4xx, 5xx',
      'BytesDownloaded',
      'Publishes',
      'BucketSizeBytes',
    ]) {
      expect(body).toContain(text);
    }
    // CloudFront widgets read from us-east-1 explicitly.
    expect(body).toMatch(/\\"AWS\/CloudFront\\",\\"Requests\\".*\\"region\\":\\"us-east-1\\"/);
    // Cache hit rate needs paid additional metrics, so it is a note by default.
    expect(body).not.toContain('CacheHitRate');
  });

  it('keeps CloudFront additional metrics off unless the flag is on', () => {
    synth().template.resourceCountIs('AWS::CloudFront::MonitoringSubscription', 0);
    const { template } = synth({ cloudFrontAdditionalMetrics: true });
    template.hasResourceProperties('AWS::CloudFront::MonitoringSubscription', {
      MonitoringSubscription: {
        RealtimeMetricsSubscriptionConfig: { RealtimeMetricsSubscriptionStatus: 'Enabled' },
      },
    });
    expect(dashboardBody(template)).toContain('CacheHitRate');
  });

  it('rejects a stage name that would make invalid resource names', () => {
    expect(() => synth({ stage: 'my stage' })).toThrow(/stage/);
  });

  it('exports the dashboard URL and topic ARN', () => {
    const { template } = synth();
    const outputs = Object.keys(template.findOutputs('*'));
    expect(outputs.some((k) => k.includes('DashboardUrl'))).toBe(true);
    expect(outputs.some((k) => k.includes('AlarmTopicArn'))).toBe(true);
  });
});

describe('monitorStack on the real app stack', () => {
  let webAssetsDir: string;

  beforeAll(() => {
    webAssetsDir = mkdtempSync(path.join(tmpdir(), 'longtweet-monitoring-'));
    mkdirSync(path.join(webAssetsDir, 'assets'));
    writeFileSync(path.join(webAssetsDir, 'index.html'), '<!doctype html><html></html>');
    writeFileSync(path.join(webAssetsDir, '404.html'), '<!doctype html><html></html>');
    writeFileSync(path.join(webAssetsDir, 'assets', 'app.js'), '');
  });
  afterAll(() => rmSync(webAssetsDir, { recursive: true, force: true }));

  it('attaches to LongTweetStack through its monitoring hook, with the stage config', () => {
    const app = new App();
    const config = { ...stageConfig('staging'), alarmEmail: 'ops@example.com' };
    const stack = new LongTweetStack(app, stackName('staging'), {
      config,
      webAssetsDir,
      env: { account: '123456789012', region: DEPLOY_REGION },
      monitoring: monitorStack,
    });
    const template = Template.fromStack(stack);

    template.resourceCountIs('AWS::CloudWatch::Alarm', ALARM_IDS.length);
    // The real function's 15 s timeout drives the duration alarm.
    const timeout = stack.fn.timeout?.toMilliseconds() ?? 0;
    expect(timeout).toBeGreaterThan(0);
    expect(alarmByName(template, 'LongTweet-staging-lambda-duration-near-timeout').Threshold).toBe(
      Math.round(timeout * 0.8),
    );
    // Publishes are counted from the stack's own log group.
    const filter = onlyProps<{ LogGroupName: unknown }>(template, 'AWS::Logs::MetricFilter');
    expect(filter.LogGroupName).toEqual({
      Ref: stack.getLogicalId(stack.logGroup.node.defaultChild as logs.CfnLogGroup),
    });
    template.hasResourceProperties('AWS::Budgets::Budget', {
      Budget: Match.objectLike({ BudgetLimit: { Amount: config.monthlyBudgetUsd, Unit: 'USD' } }),
    });
    template.hasResourceProperties('AWS::SNS::Subscription', { Endpoint: 'ops@example.com' });
    template.resourceCountIs('AWS::CloudFront::MonitoringSubscription', 0);
  });
});

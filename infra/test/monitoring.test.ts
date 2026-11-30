import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { App, CfnOutput, Duration, Stack } from 'aws-cdk-lib';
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
  API_HEALTH_PATH,
  API_HEALTH_TEXT,
  DYNAMODB_OPERATIONS,
  HEALTH_CHECK_REGIONS,
  HEALTH_FIXTURE_PATH,
  HEALTH_FIXTURE_TEXT,
  Monitoring,
  type MonitoringProps,
  monitorStack,
  alarmEmailFor,
  RUNBOOK_URL,
} from '../lib/monitoring';

/** The parts of a synthesized AWS::CloudWatch::Alarm the tests read. */
interface AlarmMetric {
  Id: string;
  Expression?: string;
  MetricStat?: {
    Stat: string;
    Period: number;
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

const HEALTH_ALARM_IDS = ['site-health-check', 'api-health-check'];
const SWEEP_ALARM_IDS = [
  'deletion-sweep-failures',
  'deletion-sweep-stuck',
  'deletion-sweep-no-report',
];
/** Alarms where no data means something is down. */
const MISSING_IS_FAILING = [...HEALTH_ALARM_IDS, 'deletion-sweep-no-report'];
/** Alarms that keep their state through a gap in data. */
const MISSING_KEEPS_STATE = ['deletion-sweep-stuck'];
const ALARM_IDS = [
  ...HEALTH_ALARM_IDS,
  ...SWEEP_ALARM_IDS,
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
      // Health checks run all the time, so no data from them means failure.
      expect(alarm.TreatMissingData).toBe(
        MISSING_IS_FAILING.includes(id)
          ? 'breaching'
          : MISSING_KEEPS_STATE.includes(id)
            ? 'ignore'
            : 'notBreaching',
      );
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
    expect(operations.sort()).toEqual([
      'DeleteItem',
      'GetItem',
      'PutItem',
      'Query',
      'TransactWriteItems',
      'UpdateItem',
    ]);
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

  it('checks the health fixture page and the deep API route through CloudFront, whatever the traffic', () => {
    const { template } = synth();
    template.resourceCountIs('AWS::Route53::HealthCheck', 2);
    const checks = Object.values(
      template.findResources('AWS::Route53::HealthCheck') as Record<
        string,
        { Properties: { HealthCheckConfig: Record<string, unknown> } }
      >,
    ).map((r) => r.Properties.HealthCheckConfig);
    expect(checks.map((c) => [c.ResourcePath, c.SearchString]).sort()).toEqual(
      [
        [API_HEALTH_PATH, API_HEALTH_TEXT],
        [HEALTH_FIXTURE_PATH, HEALTH_FIXTURE_TEXT],
      ].sort(),
    );
    expect(API_HEALTH_PATH).toBe('/api/health?deep=1');
    for (const c of checks) {
      expect(c).toMatchObject({
        // A redirect or an error page must not pass: the body has to match.
        Type: 'HTTPS_STR_MATCH',
        Port: 443,
        EnableSNI: true,
        RequestInterval: 30,
        FailureThreshold: 3,
        Regions: HEALTH_CHECK_REGIONS,
      });
      // The distribution's own domain when the stage has no custom domain.
      expect(JSON.stringify(c.FullyQualifiedDomainName)).toContain('DomainName');
    }
    for (const id of HEALTH_ALARM_IDS) {
      const alarm = alarmByName(template, `LongTweet-test-${id}`);
      expect(alarm).toMatchObject({
        Namespace: 'AWS/Route53',
        MetricName: 'HealthCheckStatus',
        Statistic: 'Minimum',
        Period: 60,
        Threshold: 1,
        ComparisonOperator: 'LessThanThreshold',
        EvaluationPeriods: 2,
        DatapointsToAlarm: 2,
        TreatMissingData: 'breaching',
      });
    }
    // The fixture ships with the site deploy; monitoring writes nothing.
    template.resourceCountIs('Custom::AWS', 0);
  });

  it('points the health checks at the custom domain when there is one', () => {
    const { template } = synth({ siteDomainName: 'staging.example.com' });
    template.allResourcesProperties('AWS::Route53::HealthCheck', {
      HealthCheckConfig: Match.objectLike({ FullyQualifiedDomainName: 'staging.example.com' }),
    });
  });

  it('alarms on the deletion sweep from its log line: failures, a stuck job, no report', () => {
    const { template } = synth();
    template.hasResourceProperties('AWS::Logs::MetricFilter', {
      LogGroupName: { Ref: Match.stringLikeRegexp('FnLogs') },
      // Level "error" covers a failed job and a sweep that could not run.
      FilterPattern: '{ ($.msg = "sweep") && ($.level = "error") }',
      MetricTransformations: [
        {
          MetricNamespace: 'LongTweet/test',
          MetricName: 'SweepFailures',
          MetricValue: '1',
          Unit: 'Count',
        },
      ],
    });
    template.hasResourceProperties('AWS::Logs::MetricFilter', {
      // Every sweep that ran reports its oldest open deletion.
      FilterPattern: '{ ($.msg = "sweep") && ($.oldestOpenSeconds >= 0) }',
      MetricTransformations: [
        {
          MetricNamespace: 'LongTweet/test',
          MetricName: 'SweepOldestOpenSeconds',
          MetricValue: '$.oldestOpenSeconds',
          Unit: 'Seconds',
        },
      ],
    });
    const failures = alarmByName(template, 'LongTweet-test-deletion-sweep-failures');
    expect(
      metricStats(failures).map(
        (m) => `${m.Metric.Namespace}/${m.Metric.MetricName}:${m.Stat}:${m.Period}`,
      ),
    ).toEqual(['LongTweet/test/SweepFailures:Sum:900']);
    expect(failures).toMatchObject({
      Threshold: 1,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      EvaluationPeriods: 3,
      DatapointsToAlarm: 2,
      TreatMissingData: 'notBreaching',
    });
    // One report of a deletion open over an hour fires it; a gap keeps it on.
    const stuck = alarmByName(template, 'LongTweet-test-deletion-sweep-stuck');
    expect(metricStats(stuck).map((m) => `${m.Metric.MetricName}:${m.Stat}:${m.Period}`)).toEqual([
      'SweepOldestOpenSeconds:Maximum:900',
    ]);
    expect(stuck).toMatchObject({
      Threshold: 3600,
      ComparisonOperator: 'GreaterThanThreshold',
      EvaluationPeriods: 1,
      DatapointsToAlarm: 1,
      TreatMissingData: 'ignore',
    });
    // The heartbeat: no sweep report in four fifteen-minute periods fires it.
    // Empty periods are filled with an explicit 0, not left missing.
    const noReport = alarmByName(template, 'LongTweet-test-deletion-sweep-no-report');
    const expression = noReport.Metrics.find((m) => m.Expression);
    expect(expression?.Expression).toBe('FILL(reports, 0)');
    expect(
      metricStats(noReport).map((m) => `${m.Metric.MetricName}:${m.Stat}:${m.Period}`),
    ).toEqual(['SweepOldestOpenSeconds:SampleCount:900']);
    expect(noReport.Metrics.find((m) => m.MetricStat)).toMatchObject({
      Id: 'reports',
      ReturnData: false,
    });
    expect(noReport).toMatchObject({
      Threshold: 1,
      ComparisonOperator: 'LessThanThreshold',
      EvaluationPeriods: 4,
      DatapointsToAlarm: 4,
      // No sweep report at all must fire, not stay quiet.
      TreatMissingData: 'breaching',
    });
    expect(dashboardBody(template)).toContain('Deletion sweep: failed runs and oldest open');
  });

  it('can leave the deletion sweep alarms out', () => {
    const { template } = synth({ deletionSweep: false });
    template.resourceCountIs('AWS::Logs::MetricFilter', 1);
    template.resourceCountIs('AWS::CloudWatch::Alarm', ALARM_IDS.length - SWEEP_ALARM_IDS.length);
  });

  it('can leave the health checks out', () => {
    const { template } = synth({ healthChecks: false });
    template.resourceCountIs('AWS::Route53::HealthCheck', 0);
    template.resourceCountIs('AWS::CloudWatch::Alarm', ALARM_IDS.length - 2);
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
    const app = new App({ context: { alarmEmail: 'ops@example.com' } });
    const config = stageConfig('staging');
    const stack = new LongTweetStack(app, stackName('staging'), {
      config,
      webAssetsDir,
      env: { account: '123456789012', region: DEPLOY_REGION },
      monitoring: monitorStack,
    });
    const template = Template.fromStack(stack);

    // Staging leaves the Route 53 health checks off to stay nearly free.
    // The owner relay adds a backlog alarm alongside the two dead-letter alarms.
    template.resourceCountIs(
      'AWS::CloudWatch::Alarm',
      ALARM_IDS.length - HEALTH_ALARM_IDS.length + 3,
    );
    for (const component of ['ingest', 'stream']) {
      template.hasResourceProperties('AWS::CloudWatch::Alarm', {
        AlarmName: `LongTweet-staging-owner-${component}-dead-letter`,
        AlarmActions: [Match.anyValue()],
        OKActions: [Match.anyValue()],
      });
    }
    const topic = template.getResourceId('AWS::SNS::Topic', {
      Properties: { TopicName: 'LongTweet-staging-alarms' },
    });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'LongTweet-staging-owner-relay-fallback-pending',
      MetricName: 'OwnerRelayFallbackPending',
      Namespace: 'LongTweet/staging',
      Period: 300,
      EvaluationPeriods: 3,
      DatapointsToAlarm: 2,
      Threshold: 1,
      TreatMissingData: 'breaching',
      AlarmActions: [{ Ref: topic }],
      OKActions: [{ Ref: topic }],
    });
    template.resourceCountIs('AWS::Route53::HealthCheck', 0);
    // The real function's 15 s timeout drives the duration alarm.
    const timeout = stack.fn.timeout?.toMilliseconds() ?? 0;
    expect(timeout).toBeGreaterThan(0);
    expect(alarmByName(template, 'LongTweet-staging-lambda-duration-near-timeout').Threshold).toBe(
      Math.round(timeout * 0.8),
    );
    // Publishes are counted from the stack's own log group.
    const filter = onlyProps<{ LogGroupName: unknown }>(template, 'AWS::Logs::MetricFilter', {
      MetricTransformations: [Match.objectLike({ MetricName: 'Publishes' })],
    });
    expect(filter.LogGroupName).toEqual({
      Ref: stack.getLogicalId(stack.logGroup.node.defaultChild as logs.CfnLogGroup),
    });
    template.hasResourceProperties('AWS::Budgets::Budget', {
      Budget: Match.objectLike({ BudgetLimit: { Amount: config.monthlyBudgetUsd, Unit: 'USD' } }),
    });
    // The email is a deploy parameter; the local context value is only its default.
    template.hasResourceProperties('AWS::SNS::Subscription', { Endpoint: { Ref: 'AlarmEmail' } });
    template.hasParameter('AlarmEmail', { NoEcho: true, Default: 'ops@example.com' });
    template.resourceCountIs('AWS::CloudFront::MonitoringSubscription', 0);
  });

  it('turns the health checks on for production from its stage config', () => {
    expect(stageConfig('production').healthChecks).toBe(true);
    expect(stageConfig('staging').healthChecks).toBeFalsy();
    expect(stageConfig('dev-rico').healthChecks).toBeFalsy();
    const app = new App({ context: { alarmEmail: 'ops@example.com' } });
    const stack = new LongTweetStack(app, stackName('production'), {
      config: stageConfig('production'),
      webAssetsDir,
      env: { account: '123456789012', region: DEPLOY_REGION },
      monitoring: monitorStack,
    });
    const template = Template.fromStack(stack);
    template.resourceCountIs('AWS::Route53::HealthCheck', 2);
    template.resourceCountIs('AWS::CloudWatch::Alarm', ALARM_IDS.length + 3);
  });
});

describe('alarmEmailFor', () => {
  const scope = (context: Record<string, string> = {}) =>
    new Stack(new App({ context }), 'S', { env: { account: '111111111111', region: 'us-east-1' } });
  const parameter = (stack: Stack) =>
    (Template.fromStack(stack).toJSON() as { Parameters?: Record<string, Record<string, unknown>> })
      .Parameters?.AlarmEmail;

  it('makes staging and production take the email as a required NoEcho deploy parameter', () => {
    for (const stage of ['staging', 'production']) {
      const stack = scope();
      const value = alarmEmailFor(stack, stage, {});
      expect(value).toMatch(/\$\{Token\[/);
      new CfnOutput(stack, 'Probe', { value: value ?? '' });
      const p = parameter(stack);
      // No default: a deploy without --parameters AlarmEmail=... fails.
      expect(p).toMatchObject({ Type: 'String', NoEcho: true });
      expect(p).not.toHaveProperty('Default');
      expect(String(p?.AllowedPattern)).toContain('@');
    }
  });

  it('uses a local email from context or the environment as the default, never committed', () => {
    const viaContext = scope({ alarmEmail: 'a@example.com' });
    new CfnOutput(viaContext, 'Probe', { value: alarmEmailFor(viaContext, 'staging', {}) ?? '' });
    expect(parameter(viaContext)?.Default).toBe('a@example.com');
    const viaEnv = scope();
    new CfnOutput(viaEnv, 'Probe', {
      value: alarmEmailFor(viaEnv, 'production', { LONGTWEET_ALARM_EMAIL: 'b@example.com' }) ?? '',
    });
    expect(parameter(viaEnv)?.Default).toBe('b@example.com');
  });

  it('keeps it optional and literal for a personal dev stage, and rejects a malformed one', () => {
    expect(alarmEmailFor(scope(), 'dev-rico', {})).toBe(undefined);
    expect(alarmEmailFor(scope(), 'dev-rico', { LONGTWEET_ALARM_EMAIL: 'c@example.com' })).toBe(
      'c@example.com',
    );
    expect(() =>
      alarmEmailFor(scope(), 'staging', { LONGTWEET_ALARM_EMAIL: 'not an email' }),
    ).toThrow(/not an email address/);
  });
});

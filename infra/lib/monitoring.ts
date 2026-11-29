/**
 * Monitoring for one Long Tweet stage.
 *
 * One construct adds everything an operator needs to know the site is healthy:
 * CloudWatch alarms (each with the reason for its threshold), one SNS topic for
 * alarm and budget notifications, an AWS Budgets monthly cost budget and a
 * CloudWatch dashboard with the golden signals for reads and writes.
 *
 * Reads go to CloudFront only, so the read signals are CloudFront metrics.
 * CloudFront publishes its metrics in us-east-1 only, and a CloudWatch alarm can
 * only watch metrics in its own region, so this construct must live in a
 * us-east-1 stack. It refuses any other region instead of creating alarms that
 * would never fire. Dashboards can read across regions, and the CloudFront
 * widgets name us-east-1 explicitly.
 *
 * The construct only takes the resources as props (typed with the aws-cdk-lib
 * interfaces), so it can be attached to the app stack in one line and tested on
 * its own with stand-in resources.
 */
import { Annotations, Aws, CfnOutput, Duration, Stack, Token } from 'aws-cdk-lib';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as budgets from 'aws-cdk-lib/aws-budgets';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import * as cr from 'aws-cdk-lib/custom-resources';
import { Construct } from 'constructs';

/** CloudFront publishes metrics only here, with the dimension Region=Global. */
export const CLOUDFRONT_METRICS_REGION = 'us-east-1';

/** Every alarm description links to the matching section of the runbook. */
export const RUNBOOK_URL = 'https://github.com/ricokahler/longtweet.io/blob/master/docs/runbook.md';

/**
 * The DynamoDB operations the app uses (the same five its IAM policy allows).
 * DynamoDB reports SystemErrors per operation, and every metric in an alarm
 * is billed, so the alarm sums only these.
 */
export const DYNAMODB_OPERATIONS: readonly dynamodb.Operation[] = [
  dynamodb.Operation.GET_ITEM,
  dynamodb.Operation.PUT_ITEM,
  dynamodb.Operation.UPDATE_ITEM,
  dynamodb.Operation.DELETE_ITEM,
  dynamodb.Operation.QUERY,
];

/**
 * Matches the one structured log line the Lambda writes for each API request
 * when that request is a successful publish:
 * {"msg":"request","route":"POST /api/posts","status":201,...}
 * A log metric filter turns it into the "publishes" metric, so the app needs
 * no extra metrics code and nothing about the post or its author is recorded.
 */
export const DEFAULT_PUBLISH_FILTER_PATTERN: logs.IFilterPattern = logs.FilterPattern.all(
  logs.FilterPattern.stringValue('$.msg', '=', 'request'),
  logs.FilterPattern.stringValue('$.route', '=', 'POST /api/posts'),
  logs.FilterPattern.numberValue('$.status', '=', 201),
);

/**
 * A synthetic page stored where post pages live (posts/<id>) and read through
 * CloudFront by a Route 53 health check. It is not a post: no account owns
 * it, it has no record in the table, and it says so. The id has the shape of
 * a post id, so the request takes the same path a reader's does.
 */
export const HEALTH_FIXTURE_ID = 'lt-health';
export const HEALTH_FIXTURE_TEXT = 'Long Tweet health check. This page is not a post.';
const HEALTH_FIXTURE_HTML =
  '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
  '<meta name="robots" content="noindex, nofollow"><title>Long Tweet health check</title>' +
  `</head><body><p>${HEALTH_FIXTURE_TEXT}</p></body></html>`;

/** The API route the API health check calls (no auth, no storage). */
export const API_HEALTH_PATH = '/api/health';

/**
 * Route 53 health checkers in three regions: enough to tell an outage from
 * one checker's network trouble, and fewer requests than the default (all
 * regions). Route 53 health check metrics exist only in us-east-1.
 */
export const HEALTH_CHECK_REGIONS = ['us-east-1', 'us-west-2', 'eu-west-1'];

/** Stages that must have someone to tell when an alarm fires. */
export const ALARM_EMAIL_REQUIRED_STAGES = ['staging', 'production'];

export interface MonitoringProps {
  /** Stage name, such as staging or production. Used in every name. */
  readonly stage: string;
  /** The API Lambda (Hono app). */
  readonly fn: lambda.IFunction;
  /**
   * The Lambda timeout. Defaults to `fn.timeout` when `fn` is a
   * `lambda.Function`, otherwise to Lambda's default of 3 seconds.
   */
  readonly fnTimeout?: Duration;
  /**
   * The Lambda's log group, used to count publishes. Pass the LogGroup the
   * stack creates so the metric filter is created after it.
   * @default the log group named /aws/lambda/<function name>
   */
  readonly logGroup?: logs.ILogGroup;
  /** @default DEFAULT_PUBLISH_FILTER_PATTERN */
  readonly publishFilterPattern?: logs.IFilterPattern;
  /** The HTTP API behind CloudFront /api/*. */
  readonly api: apigwv2.IHttpApi;
  /** The table for accounts, sessions and the post index. */
  readonly table: dynamodb.ITable;
  /** The bucket for post pages (posts/) and the app (app/). */
  readonly bucket: s3.IBucket;
  /** The distribution that serves every read. */
  readonly distribution: cloudfront.IDistribution;
  /**
   * Where alarm and budget notifications go. When unset the topic has no
   * subscription and nobody is told. `monitorStack` requires it for staging
   * and production (see `resolveAlarmEmail`).
   */
  readonly alarmEmail?: string;
  /**
   * The host the health checks call: the custom domain if the stage has one.
   * @default the distribution's cloudfront.net domain
   */
  readonly siteDomainName?: string;
  /**
   * Route 53 health checks on the fixture page and the API health route,
   * with alarms that treat missing data as failing. They cost a little each
   * month (docs/cost.md).
   * @default true
   */
  readonly healthChecks?: boolean;
  /**
   * Monthly cost budget in US dollars. AWS Budgets tracks the whole AWS
   * account, so when stages share an account set it on one stage only.
   * @default no budget
   */
  readonly monthlyBudgetUsd?: number;
  /**
   * Turn on CloudFront additional metrics: cache hit rate, origin latency and
   * error rates per status code. This costs extra (they are billed as
   * CloudWatch custom metrics, per distribution), so it is off by default.
   * @default false
   */
  readonly cloudFrontAdditionalMetrics?: boolean;
}

/** One alarm, with the reason for its threshold written down. */
export interface AlarmSpec {
  /** Short id, used in the alarm name and as the runbook anchor. */
  readonly id: string;
  readonly title: string;
  readonly metric: cloudwatch.IMetric;
  readonly threshold: number;
  readonly comparisonOperator: cloudwatch.ComparisonOperator;
  readonly evaluationPeriods: number;
  readonly datapointsToAlarm: number;
  /** Why this threshold. Goes into the alarm description and the email. */
  readonly reason: string;
  /** @default NOT_BREACHING: no traffic is not an outage. */
  readonly treatMissingData?: cloudwatch.TreatMissingData;
}

const FIVE_MINUTES = Duration.minutes(5);

export class Monitoring extends Construct {
  /** Alarm and budget notifications go here. */
  public readonly topic: sns.Topic;
  /** Every alarm, keyed by its id (such as lambda-errors). */
  public readonly alarms: Record<string, cloudwatch.Alarm> = {};
  public readonly dashboard: cloudwatch.Dashboard;
  public readonly budget?: budgets.CfnBudget;
  /** Successful publishes, counted from the Lambda logs. */
  public readonly publishesMetric: cloudwatch.Metric;
  /** Route 53 health checks, keyed by alarm id. */
  public readonly healthChecks: Record<string, route53.CfnHealthCheck> = {};

  private readonly prefix: string;

  constructor(scope: Construct, id: string, props: MonitoringProps) {
    super(scope, id);

    if (!/^[A-Za-z0-9-]+$/.test(props.stage)) {
      throw new Error(`Monitoring: stage must be letters, digits or hyphens, got "${props.stage}"`);
    }
    this.prefix = `LongTweet-${props.stage}`;

    const stack = Stack.of(this);
    if (Token.isUnresolved(stack.region)) {
      Annotations.of(this).addWarningV2(
        'longtweet:monitoring-region',
        'Monitoring: the stack has no explicit region. CloudFront metrics exist only in us-east-1, so deploy this stack to us-east-1 or the CloudFront alarm never fires.',
      );
    } else if (stack.region !== CLOUDFRONT_METRICS_REGION) {
      throw new Error(
        `Monitoring: the stack is in ${stack.region}, but CloudFront metrics exist only in us-east-1 and an alarm can only watch metrics in its own region. Deploy the stack to us-east-1.`,
      );
    }

    // One topic for alarms and budget alerts. Alarm messages carry no personal
    // data, so it uses SNS default encryption at rest and only accepts TLS.
    this.topic = new sns.Topic(this, 'AlarmTopic', {
      topicName: `${this.prefix}-alarms`,
      displayName: `Long Tweet ${props.stage} alarms`,
      enforceSSL: true,
    });
    // Adding any statement replaces the default topic policy, so name both
    // services that publish here, scoped to this account.
    this.topic.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'AllowCloudWatchAlarms',
        principals: [new iam.ServicePrincipal('cloudwatch.amazonaws.com')],
        actions: ['sns:Publish'],
        resources: [this.topic.topicArn],
        conditions: {
          StringEquals: { 'aws:SourceAccount': Aws.ACCOUNT_ID },
          ArnLike: {
            'aws:SourceArn': `arn:${Aws.PARTITION}:cloudwatch:${Aws.REGION}:${Aws.ACCOUNT_ID}:alarm:*`,
          },
        },
      }),
    );
    this.topic.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'AllowBudgets',
        principals: [new iam.ServicePrincipal('budgets.amazonaws.com')],
        actions: ['sns:Publish'],
        resources: [this.topic.topicArn],
        conditions: {
          StringEquals: { 'aws:SourceAccount': Aws.ACCOUNT_ID },
          ArnLike: {
            'aws:SourceArn': `arn:${Aws.PARTITION}:budgets::${Aws.ACCOUNT_ID}:*`,
          },
        },
      }),
    );
    if (props.alarmEmail) {
      this.topic.addSubscription(new subscriptions.EmailSubscription(props.alarmEmail));
    }

    if (props.cloudFrontAdditionalMetrics) {
      // Same resource the Distribution L2 creates for publishAdditionalMetrics.
      // Do not also set that flag on the distribution.
      new cloudfront.CfnMonitoringSubscription(this, 'CloudFrontAdditionalMetrics', {
        distributionId: props.distribution.distributionId,
        monitoringSubscription: {
          realtimeMetricsSubscriptionConfig: {
            realtimeMetricsSubscriptionStatus: 'Enabled',
          },
        },
      });
    }

    const logGroup =
      props.logGroup ??
      logs.LogGroup.fromLogGroupName(
        this,
        'FunctionLogGroup',
        `/aws/lambda/${props.fn.functionName}`,
      );
    const publishFilter = new logs.MetricFilter(this, 'PublishesFilter', {
      logGroup,
      filterPattern: props.publishFilterPattern ?? DEFAULT_PUBLISH_FILTER_PATTERN,
      metricNamespace: `LongTweet/${props.stage}`,
      metricName: 'Publishes',
      metricValue: '1',
      unit: cloudwatch.Unit.COUNT,
    });
    this.publishesMetric = publishFilter.metric({
      statistic: cloudwatch.Stats.SUM,
      period: Duration.hours(1),
      label: 'Publishes per hour',
    });

    const timeout = resolveTimeout(props);
    const specs = buildAlarmSpecs(props, timeout);
    if (props.healthChecks ?? true) {
      specs.push(...this.createHealthChecks(props));
    }
    for (const spec of specs) {
      this.alarms[spec.id] = this.createAlarm(spec);
    }

    this.dashboard = this.createDashboard(props, timeout);

    if (props.monthlyBudgetUsd !== undefined && props.monthlyBudgetUsd > 0) {
      this.budget = this.createBudget(props.stage, props.monthlyBudgetUsd);
    }

    new CfnOutput(this, 'DashboardUrl', {
      description: `CloudWatch dashboard for Long Tweet ${props.stage}`,
      value: `https://${Aws.REGION}.console.aws.amazon.com/cloudwatch/home?region=${Aws.REGION}#dashboards/dashboard/${this.prefix}`,
    });
    new CfnOutput(this, 'AlarmTopicArn', {
      description: 'SNS topic for alarm and budget notifications',
      value: this.topic.topicArn,
    });
  }

  private createAlarm(spec: AlarmSpec): cloudwatch.Alarm {
    const alarm = new cloudwatch.Alarm(this, `Alarm-${spec.id}`, {
      alarmName: `${this.prefix}-${spec.id}`,
      alarmDescription: `${spec.title}. ${spec.reason} Runbook: ${RUNBOOK_URL}#${spec.id}`,
      metric: spec.metric,
      threshold: spec.threshold,
      comparisonOperator: spec.comparisonOperator,
      evaluationPeriods: spec.evaluationPeriods,
      datapointsToAlarm: spec.datapointsToAlarm,
      // No traffic is not an outage for this site; quiet hours are normal.
      // Health checks say otherwise: no data from them means no checks ran.
      treatMissingData: spec.treatMissingData ?? cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    const action = new cwActions.SnsAction(this.topic);
    alarm.addAlarmAction(action);
    alarm.addOkAction(action);
    return alarm;
  }

  /**
   * Synthetic checks that do not depend on traffic. The rate alarms need a
   * minimum number of requests, so on a quiet night a full outage, or a bucket
   * policy that makes S3 answer 403 (which readers see as 404), would stay
   * green. These checks call the site every 30 seconds from three regions.
   */
  private createHealthChecks(props: MonitoringProps): AlarmSpec[] {
    const fixtureKey = `posts/${HEALTH_FIXTURE_ID}`;
    // Writes the fixture page on every deploy and removes it with the stack.
    const object = {
      service: 'S3',
      action: 'putObject',
      parameters: {
        Bucket: props.bucket.bucketName,
        Key: fixtureKey,
        Body: HEALTH_FIXTURE_HTML,
        ContentType: 'text/html; charset=utf-8',
        CacheControl: 'public, max-age=60',
      },
      physicalResourceId: cr.PhysicalResourceId.of(fixtureKey),
    };
    new cr.AwsCustomResource(this, 'HealthFixture', {
      onCreate: object,
      onUpdate: object,
      onDelete: {
        service: 'S3',
        action: 'deleteObject',
        parameters: { Bucket: props.bucket.bucketName, Key: fixtureKey },
      },
      policy: cr.AwsCustomResourcePolicy.fromStatements([
        new iam.PolicyStatement({
          actions: ['s3:PutObject', 's3:DeleteObject'],
          resources: [props.bucket.arnForObjects(fixtureKey)],
        }),
      ]),
      installLatestAwsSdk: false,
      logGroup: new logs.LogGroup(this, 'HealthFixtureLogs', {
        retention: logs.RetentionDays.ONE_MONTH,
      }),
    });

    const host = props.siteDomainName ?? props.distribution.distributionDomainName;
    const check = (id: string, path: string) => {
      const healthCheck = new route53.CfnHealthCheck(this, `HealthCheck-${id}`, {
        healthCheckConfig: {
          type: 'HTTPS',
          fullyQualifiedDomainName: host,
          port: 443,
          resourcePath: path,
          enableSni: true,
          requestInterval: 30,
          failureThreshold: 3,
          regions: HEALTH_CHECK_REGIONS,
        },
        healthCheckTags: [{ key: 'Name', value: `${this.prefix}-${id}` }],
      });
      this.healthChecks[id] = healthCheck;
      return new cloudwatch.Metric({
        namespace: 'AWS/Route53',
        metricName: 'HealthCheckStatus',
        dimensionsMap: { HealthCheckId: healthCheck.attrHealthCheckId },
        region: CLOUDFRONT_METRICS_REGION,
        statistic: cloudwatch.Stats.MINIMUM,
        period: Duration.minutes(1),
      });
    };
    const LT = cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD;
    const BREACHING = cloudwatch.TreatMissingData.BREACHING;
    return [
      {
        id: 'site-health-check',
        title: 'Reads: the synthetic page is failing through CloudFront for 2 minutes',
        metric: check('site-health-check', `/${HEALTH_FIXTURE_ID}`),
        threshold: 1,
        comparisonOperator: LT,
        evaluationPeriods: 2,
        datapointsToAlarm: 2,
        treatMissingData: BREACHING,
        reason:
          'Route 53 reads a synthetic page under posts/ through CloudFront, the routing function and S3 every 30 seconds from 3 regions; it must return 2xx. This fires on a full outage or a broken bucket policy at any traffic level, which the rate alarms cannot. Missing data counts as failing.',
      },
      {
        id: 'api-health-check',
        title: 'Writes: GET /api/health is failing through CloudFront for 2 minutes',
        metric: check('api-health-check', API_HEALTH_PATH),
        threshold: 1,
        comparisonOperator: LT,
        evaluationPeriods: 2,
        datapointsToAlarm: 2,
        treatMissingData: BREACHING,
        reason:
          'Route 53 calls GET /api/health through CloudFront, API Gateway and the Lambda every 30 seconds from 3 regions; it must return 2xx. Sign-in and publishing are down when this fails, even if nobody is trying. Missing data counts as failing.',
      },
    ];
  }

  private createBudget(stage: string, amountUsd: number): budgets.CfnBudget {
    const subscriber = { subscriptionType: 'SNS', address: this.topic.topicArn };
    const notify = (
      notificationType: 'ACTUAL' | 'FORECASTED',
      threshold: number,
    ): budgets.CfnBudget.NotificationWithSubscribersProperty => ({
      notification: {
        notificationType,
        comparisonOperator: 'GREATER_THAN',
        threshold,
        thresholdType: 'PERCENTAGE',
      },
      subscribers: [subscriber],
    });
    const budget = new budgets.CfnBudget(this, 'MonthlyCostBudget', {
      budget: {
        budgetName: `${this.prefix}-monthly-cost`,
        budgetType: 'COST',
        timeUnit: 'MONTHLY',
        budgetLimit: { amount: amountUsd, unit: 'USD' },
      },
      notificationsWithSubscribers: [
        // Early warning while there is still time to look.
        notify('ACTUAL', 80),
        // AWS expects the month to end over budget.
        notify('FORECASTED', 100),
        // The budget is spent.
        notify('ACTUAL', 100),
      ],
    });
    // The topic policy must exist before Budgets checks it can publish.
    budget.node.addDependency(this.topic);
    Annotations.of(this).addInfo(
      `Monitoring: the ${stage} budget covers the whole AWS account, not only this stack.`,
    );
    return budget;
  }

  private createDashboard(props: MonitoringProps, timeout: Duration): cloudwatch.Dashboard {
    const cf = cloudFrontMetrics(props.distribution);
    const { fn, api, table, bucket } = props;
    const dashboard = new cloudwatch.Dashboard(this, 'Dashboard', {
      dashboardName: this.prefix,
      defaultInterval: Duration.days(1),
    });

    const h = 6;
    dashboard.addWidgets(
      new cloudwatch.TextWidget({
        width: 24,
        height: 2,
        markdown: [
          `# Long Tweet ${props.stage}`,
          `Reads are served by CloudFront only (posts are static pages in S3). Writes go through API Gateway and one Lambda. [Runbook](${RUNBOOK_URL})`,
        ].join('\n'),
      }),
    );

    // Reads: CloudFront, the only thing readers touch.
    dashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'Reads: CloudFront requests',
        width: 6,
        height: h,
        left: [cf('Requests', cloudwatch.Stats.SUM, 'Requests')],
        leftYAxis: { min: 0 },
      }),
      new cloudwatch.GraphWidget({
        title: 'Reads: bytes downloaded',
        width: 6,
        height: h,
        left: [cf('BytesDownloaded', cloudwatch.Stats.SUM, 'Bytes downloaded')],
        leftYAxis: { min: 0 },
      }),
      new cloudwatch.GraphWidget({
        title: 'Reads: error rate (%)',
        width: 6,
        height: h,
        left: [
          cf('5xxErrorRate', cloudwatch.Stats.AVERAGE, '5xx'),
          cf('4xxErrorRate', cloudwatch.Stats.AVERAGE, '4xx (includes unknown post links)'),
        ],
        leftYAxis: { min: 0 },
        leftAnnotations: [
          { value: CLOUDFRONT_5XX_RATE_THRESHOLD, label: '5xx alarm', color: cloudwatch.Color.RED },
        ],
      }),
      props.cloudFrontAdditionalMetrics
        ? new cloudwatch.GraphWidget({
            title: 'Reads: cache hit rate (%)',
            width: 6,
            height: h,
            left: [cf('CacheHitRate', cloudwatch.Stats.AVERAGE, 'Cache hit rate')],
            leftYAxis: { min: 0, max: 100 },
          })
        : new cloudwatch.TextWidget({
            width: 6,
            height: h,
            markdown:
              '### Reads: cache hit rate\nCloudFront reports cache hit rate only with additional metrics, which cost extra. Turn on `cloudFrontAdditionalMetrics` in the stage config to see it here.',
          }),
    );

    // Writes: publishes, the Lambda and the API in front of it.
    dashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'Writes: publishes per hour',
        width: 6,
        height: h,
        left: [this.publishesMetric],
        leftYAxis: { min: 0 },
      }),
      new cloudwatch.GraphWidget({
        title: 'Writes: Lambda duration (ms)',
        width: 6,
        height: h,
        left: [
          fn.metricDuration({
            statistic: cloudwatch.Stats.p(50),
            period: FIVE_MINUTES,
            label: 'p50',
          }),
          fn.metricDuration({
            statistic: cloudwatch.Stats.p(95),
            period: FIVE_MINUTES,
            label: 'p95',
          }),
          fn.metricDuration({
            statistic: cloudwatch.Stats.p(99),
            period: FIVE_MINUTES,
            label: 'p99',
          }),
        ],
        leftYAxis: { min: 0 },
        leftAnnotations: [
          { value: timeout.toMilliseconds(), label: 'timeout', color: cloudwatch.Color.RED },
        ],
      }),
      new cloudwatch.GraphWidget({
        title: 'Writes: Lambda invocations and errors',
        width: 6,
        height: h,
        left: [fn.metricInvocations({ statistic: cloudwatch.Stats.SUM, period: FIVE_MINUTES })],
        right: [
          fn.metricErrors({ statistic: cloudwatch.Stats.SUM, period: FIVE_MINUTES }),
          fn.metricThrottles({ statistic: cloudwatch.Stats.SUM, period: FIVE_MINUTES }),
        ],
        leftYAxis: { min: 0 },
        rightYAxis: { min: 0 },
      }),
      new cloudwatch.GraphWidget({
        title: 'Writes: API requests, 4xx, 5xx',
        width: 6,
        height: h,
        left: [api.metricCount({ period: FIVE_MINUTES, label: 'Requests' })],
        right: [
          api.metricClientError({
            statistic: cloudwatch.Stats.SUM,
            period: FIVE_MINUTES,
            label: '4xx',
          }),
          api.metricServerError({
            statistic: cloudwatch.Stats.SUM,
            period: FIVE_MINUTES,
            label: '5xx',
          }),
        ],
        leftYAxis: { min: 0 },
        rightYAxis: { min: 0 },
      }),
    );

    // Data: DynamoDB and S3 storage.
    dashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'Writes: API latency (ms)',
        width: 6,
        height: h,
        left: [
          api.metricLatency({
            statistic: cloudwatch.Stats.p(50),
            period: FIVE_MINUTES,
            label: 'p50',
          }),
          api.metricLatency({
            statistic: cloudwatch.Stats.p(95),
            period: FIVE_MINUTES,
            label: 'p95',
          }),
        ],
        leftYAxis: { min: 0 },
      }),
      new cloudwatch.GraphWidget({
        title: 'DynamoDB: consumed capacity',
        width: 6,
        height: h,
        left: [
          table.metricConsumedReadCapacityUnits({
            statistic: cloudwatch.Stats.SUM,
            period: FIVE_MINUTES,
            label: 'Read units',
          }),
          table.metricConsumedWriteCapacityUnits({
            statistic: cloudwatch.Stats.SUM,
            period: FIVE_MINUTES,
            label: 'Write units',
          }),
        ],
        leftYAxis: { min: 0 },
      }),
      new cloudwatch.GraphWidget({
        title: 'DynamoDB: throttles and system errors',
        width: 6,
        height: h,
        left: [dynamoThrottles(table), dynamoSystemErrors(table)],
        leftYAxis: { min: 0 },
      }),
      new cloudwatch.GraphWidget({
        title: 'S3: stored pages (daily)',
        width: 6,
        height: h,
        left: [s3Metric(bucket, 'BucketSizeBytes', 'StandardStorage', 'Bytes')],
        right: [s3Metric(bucket, 'NumberOfObjects', 'AllStorageTypes', 'Objects')],
        leftYAxis: { min: 0 },
        rightYAxis: { min: 0 },
      }),
    );

    // Health checks, and throttles split by operation: aggregate numbers that
    // show where pressure is without recording any key, post id or user.
    const healthMetrics = Object.entries(this.healthChecks).map(
      ([id, check]) =>
        new cloudwatch.Metric({
          namespace: 'AWS/Route53',
          metricName: 'HealthCheckStatus',
          dimensionsMap: { HealthCheckId: check.attrHealthCheckId },
          region: CLOUDFRONT_METRICS_REGION,
          statistic: cloudwatch.Stats.MINIMUM,
          period: Duration.minutes(1),
          label: id,
        }),
    );
    dashboard.addWidgets(
      healthMetrics.length > 0
        ? new cloudwatch.GraphWidget({
            title: 'Health checks (1 = healthy)',
            width: 12,
            height: h,
            left: healthMetrics,
            leftYAxis: { min: 0, max: 1 },
          })
        : new cloudwatch.TextWidget({
            width: 12,
            height: h,
            markdown: '### Health checks\nHealth checks are off for this stage.',
          }),
      new cloudwatch.GraphWidget({
        title: 'DynamoDB: throttled requests by operation',
        width: 12,
        height: h,
        left: DYNAMODB_OPERATIONS.map((operation) =>
          table.metric('ThrottledRequests', {
            dimensionsMap: { TableName: table.tableName, Operation: operation },
            statistic: cloudwatch.Stats.SUM,
            period: FIVE_MINUTES,
            label: operation,
          }),
        ),
        leftYAxis: { min: 0 },
      }),
    );

    dashboard.addWidgets(
      new cloudwatch.AlarmStatusWidget({
        title: 'Alarms',
        width: 24,
        height: 4,
        alarms: Object.values(this.alarms),
      }),
    );
    return dashboard;
  }
}

/** Alarm when the CloudFront 5xx rate is above this percentage. */
export const CLOUDFRONT_5XX_RATE_THRESHOLD = 2;

function resolveTimeout(props: MonitoringProps): Duration {
  if (props.fnTimeout) return props.fnTimeout;
  if (props.fn instanceof lambda.Function && props.fn.timeout) return props.fn.timeout;
  return Duration.seconds(3);
}

/** Builds the alarm list. Exported for tests and kept in one place for review. */
export function buildAlarmSpecs(
  props: Pick<MonitoringProps, 'fn' | 'api' | 'table' | 'distribution'>,
  timeout: Duration,
): AlarmSpec[] {
  const { fn, api, table, distribution } = props;
  const cf = cloudFrontMetrics(distribution);
  const GTE = cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD;
  const GT = cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD;
  const timeoutMs = timeout.toMilliseconds();

  return [
    {
      id: 'lambda-errors',
      title: 'API Lambda: 3 or more errors in 5 minutes',
      metric: fn.metricErrors({ statistic: cloudwatch.Stats.SUM, period: FIVE_MINUTES }),
      threshold: 3,
      comparisonOperator: GTE,
      evaluationPeriods: 1,
      datapointsToAlarm: 1,
      reason:
        'The app turns handled failures into HTTP responses, so a Lambda error is a crash, a timeout or an out-of-memory. One can be a fluke; three in 5 minutes means sign-in or publishing is broken for people right now.',
    },
    {
      id: 'lambda-throttles',
      title: 'API Lambda: any throttled invocation in 5 minutes',
      metric: fn.metricThrottles({ statistic: cloudwatch.Stats.SUM, period: FIVE_MINUTES }),
      threshold: 1,
      comparisonOperator: GTE,
      evaluationPeriods: 1,
      datapointsToAlarm: 1,
      reason:
        'Write traffic is tiny, so a throttle means the account concurrency limit is hit (new accounts can have a very low limit) or something is flooding the API. Every throttle is a failed request, so any throttle is worth a look.',
    },
    {
      id: 'lambda-duration-near-timeout',
      title: `API Lambda: p95 duration above 80% of the ${timeout.toSeconds()} s timeout for 15 minutes`,
      metric: fn.metricDuration({ statistic: cloudwatch.Stats.p(95), period: FIVE_MINUTES }),
      threshold: Math.round(timeoutMs * 0.8),
      comparisonOperator: GT,
      evaluationPeriods: 3,
      datapointsToAlarm: 3,
      reason:
        'Requests that reach the timeout fail and are still billed. A sustained p95 near the timeout warns before that happens. Three periods in a row so one slow cold start does not page anyone.',
    },
    {
      id: 'api-5xx-rate',
      title:
        'API: 5xx rate above 5% for 10 of 15 minutes (with at least 20 requests per 5 minutes)',
      metric: new cloudwatch.MathExpression({
        expression: 'IF(requests >= 20, 100 * FILL(errors, 0) / requests, 0)',
        usingMetrics: {
          errors: api.metricServerError({ statistic: cloudwatch.Stats.SUM, period: FIVE_MINUTES }),
          // SampleCount, the HTTP API construct's default for Count.
          requests: api.metricCount({ period: FIVE_MINUTES }),
        },
        period: FIVE_MINUTES,
        label: 'API 5xx rate (%)',
      }),
      threshold: 5,
      comparisonOperator: GT,
      evaluationPeriods: 3,
      datapointsToAlarm: 2,
      reason:
        'A rate, not a count, so it scales with traffic. The 20-request floor stops one failed request at 3 a.m. from reading as 100%. The lambda-errors alarm still covers low-traffic crashes.',
    },
    {
      id: 'api-p95-latency',
      title: 'API: p95 latency above 2 seconds for 15 minutes',
      metric: api.metricLatency({ statistic: cloudwatch.Stats.p(95), period: FIVE_MINUTES }),
      threshold: 2000,
      comparisonOperator: GT,
      evaluationPeriods: 3,
      datapointsToAlarm: 3,
      reason:
        'Rendering and saving one post takes well under a second when healthy. Cold starts at low traffic can push one period up, so it must stay slow for 15 minutes.',
    },
    {
      id: 'cloudfront-5xx-rate',
      title: `CloudFront: 5xx rate above ${CLOUDFRONT_5XX_RATE_THRESHOLD}% for 10 of 15 minutes (with at least 50 requests per 5 minutes)`,
      metric: new cloudwatch.MathExpression({
        expression: 'IF(requests >= 50, FILL(rate, 0), 0)',
        usingMetrics: {
          rate: cf('5xxErrorRate', cloudwatch.Stats.AVERAGE),
          requests: cf('Requests', cloudwatch.Stats.SUM),
        },
        period: FIVE_MINUTES,
        label: 'CloudFront 5xx rate (%)',
      }),
      threshold: CLOUDFRONT_5XX_RATE_THRESHOLD,
      comparisonOperator: GT,
      evaluationPeriods: 3,
      datapointsToAlarm: 2,
      reason:
        'This is what readers see. Post pages are static files in S3, so healthy reads have almost no 5xx; 2% means S3, the routing function or the API origin is failing. 4xx is not alarmed because unknown links return 404 by design.',
    },
    {
      id: 'dynamodb-throttles',
      title: 'DynamoDB: any throttled read or write in the last 10 minutes',
      metric: dynamoThrottles(table),
      threshold: 1,
      comparisonOperator: GTE,
      // 1 of 2: FILL() turns a datapoint that has not arrived yet into 0, so a
      // second period lets a late throttle datapoint still fire the alarm.
      evaluationPeriods: 2,
      datapointsToAlarm: 1,
      reason:
        'The table is on-demand, so throttling should not happen. If it does, one key is hot (for example a rate-limit counter under attack) or the table hit an on-demand limit, and the request fails.',
    },
    {
      id: 'dynamodb-system-errors',
      title: 'DynamoDB: system errors in 2 of 3 five-minute periods',
      metric: dynamoSystemErrors(table),
      threshold: 1,
      comparisonOperator: GTE,
      evaluationPeriods: 3,
      datapointsToAlarm: 2,
      reason:
        'System errors are failures on the AWS side. The SDK retries them, so one is noise; errors in two periods out of three point at a DynamoDB problem in the region. Check the AWS Health Dashboard.',
    },
  ];
}

/** CloudFront metrics in us-east-1 with the Region=Global dimension. */
function cloudFrontMetrics(distribution: cloudfront.IDistribution) {
  return (metricName: string, statistic: string, label?: string) =>
    new cloudwatch.Metric({
      namespace: 'AWS/CloudFront',
      metricName,
      dimensionsMap: {
        DistributionId: distribution.distributionId,
        Region: 'Global',
      },
      region: CLOUDFRONT_METRICS_REGION,
      statistic,
      period: FIVE_MINUTES,
      label,
    });
}

/** Read plus write throttle events for the table (all operations, 2 metrics). */
function dynamoThrottles(table: dynamodb.ITable): cloudwatch.IMetric {
  return new cloudwatch.MathExpression({
    expression: 'FILL(reads, 0) + FILL(writes, 0)',
    usingMetrics: {
      reads: table.metric('ReadThrottleEvents', {
        statistic: cloudwatch.Stats.SUM,
        period: FIVE_MINUTES,
      }),
      writes: table.metric('WriteThrottleEvents', {
        statistic: cloudwatch.Stats.SUM,
        period: FIVE_MINUTES,
      }),
    },
    period: FIVE_MINUTES,
    label: 'Throttle events',
  });
}

function dynamoSystemErrors(table: dynamodb.ITable): cloudwatch.IMetric {
  return table.metricSystemErrorsForOperations({
    operations: [...DYNAMODB_OPERATIONS],
    period: FIVE_MINUTES,
    label: 'System errors',
  });
}

/** S3 daily storage metrics (free, reported once a day). */
function s3Metric(
  bucket: s3.IBucket,
  metricName: string,
  storageType: string,
  label: string,
): cloudwatch.Metric {
  return new cloudwatch.Metric({
    namespace: 'AWS/S3',
    metricName,
    dimensionsMap: { BucketName: bucket.bucketName, StorageType: storageType },
    statistic: cloudwatch.Stats.AVERAGE,
    period: Duration.days(1),
    label,
  });
}

/**
 * The parts of the Long Tweet app stack that monitoring attaches to. Typed by
 * shape, so this file does not depend on the stack class.
 */
export interface MonitoredStack extends Construct {
  readonly config: {
    readonly stage: string;
    readonly monthlyBudgetUsd?: number;
    readonly cloudFrontAdditionalMetrics?: boolean;
    readonly domain?: { readonly name: string };
  };
  readonly fn: lambda.IFunction;
  readonly logGroup: logs.ILogGroup;
  readonly api: apigwv2.IHttpApi;
  readonly table: dynamodb.ITable;
  readonly bucket: s3.IBucket;
  readonly distribution: cloudfront.IDistribution;
}

const EMAIL_PATTERN = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/**
 * The alarm email for a stage. It is never committed (this repository is
 * public): it comes from `-c alarmEmail=...` or the LONGTWEET_ALARM_EMAIL
 * environment variable, which the deploy workflows set from a GitHub secret.
 *
 * Staging and production refuse to synthesize without one, so a deploy can
 * never create alarms that tell nobody. Synthesizing without deploying (CI)
 * opts out explicitly with LONGTWEET_ALLOW_NO_ALARM_EMAIL=yes or
 * `-c allowNoAlarmEmail=true`.
 */
export function resolveAlarmEmail(
  scope: Construct,
  stage: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const fromContext: unknown = scope.node.tryGetContext('alarmEmail');
  const email =
    (typeof fromContext === 'string' && fromContext.trim()) ||
    env.LONGTWEET_ALARM_EMAIL?.trim() ||
    undefined;
  if (email !== undefined) {
    if (!EMAIL_PATTERN.test(email)) {
      throw new Error(`Monitoring: the alarm email for ${stage} is not an email address.`);
    }
    return email;
  }
  if (!ALARM_EMAIL_REQUIRED_STAGES.includes(stage)) return undefined;
  const allowMissing =
    env.LONGTWEET_ALLOW_NO_ALARM_EMAIL === 'yes' ||
    String(scope.node.tryGetContext('allowNoAlarmEmail') ?? '') === 'true';
  if (!allowMissing) {
    throw new Error(
      `Monitoring: ${stage} needs an alarm email. Set LONGTWEET_ALARM_EMAIL (or -c alarmEmail=...). ` +
        'To synthesize without deploying, set LONGTWEET_ALLOW_NO_ALARM_EMAIL=yes.',
    );
  }
  Annotations.of(scope).addWarningV2(
    'longtweet:monitoring-no-alarm-email',
    `Monitoring: ${stage} has no alarm email. Fine for a synth check, never for a deploy.`,
  );
  return undefined;
}

/**
 * Adds monitoring to an app stack from its stage config. The CDK app wires it
 * in one line: `new LongTweetStack(app, id, { ..., monitoring: monitorStack })`.
 */
export function monitorStack(stack: MonitoredStack): Monitoring {
  const { config } = stack;
  return new Monitoring(stack, 'Monitoring', {
    stage: config.stage,
    fn: stack.fn,
    logGroup: stack.logGroup,
    api: stack.api,
    table: stack.table,
    bucket: stack.bucket,
    distribution: stack.distribution,
    alarmEmail: resolveAlarmEmail(stack, config.stage),
    monthlyBudgetUsd: config.monthlyBudgetUsd,
    cloudFrontAdditionalMetrics: config.cloudFrontAdditionalMetrics ?? false,
    siteDomainName: config.domain?.name,
  });
}

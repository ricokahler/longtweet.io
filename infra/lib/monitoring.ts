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
import { Annotations, Aws, CfnOutput, CfnParameter, Duration, Stack, Token } from 'aws-cdk-lib';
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
import { Construct } from 'constructs';

/** CloudFront publishes metrics only here, with the dimension Region=Global. */
export const CLOUDFRONT_METRICS_REGION = 'us-east-1';

/** Every alarm description links to the matching section of the runbook. */
export const RUNBOOK_URL = 'https://github.com/ricokahler/longtweet.io/blob/master/docs/runbook.md';

/**
 * The DynamoDB operations the app calls: single-item reads and writes, Query,
 * and TransactWriteItems (session creation and other all-or-nothing writes).
 * DynamoDB reports SystemErrors and ThrottledRequests per operation, and
 * every metric in an alarm is billed, so the alarm sums only these.
 */
export const DYNAMODB_OPERATIONS: readonly dynamodb.Operation[] = [
  dynamodb.Operation.GET_ITEM,
  dynamodb.Operation.PUT_ITEM,
  dynamodb.Operation.UPDATE_ITEM,
  dynamodb.Operation.DELETE_ITEM,
  dynamodb.Operation.QUERY,
  dynamodb.Operation.TRANSACT_WRITE_ITEMS,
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
 * The deletion sweep: a scheduled run of the API function every 15 minutes
 * that finishes account deletions people asked for. It writes one line per
 * run, {"msg":"sweep","finished":n,"pending":n,"failed":n,"deferred":n,
 * "oldestOpenSeconds":n,"stalePublishesWithdrawn":n,"stalePublishesFailed":n,
 * ...}, at level "error" when a deletion job or a stale publish cleanup
 * failed. When the sweep could not run at all, the line is level "error"
 * with no counts.
 * Two log metric filters turn that line into metrics; nothing about an
 * account is recorded.
 */
export const SWEEP_FAILURE_FILTER_PATTERN: logs.IFilterPattern = logs.FilterPattern.all(
  logs.FilterPattern.stringValue('$.msg', '=', 'sweep'),
  logs.FilterPattern.stringValue('$.level', '=', 'error'),
);
/** Every sweep line that carries counts, which is every sweep that ran. */
export const SWEEP_REPORT_FILTER_PATTERN: logs.IFilterPattern = logs.FilterPattern.all(
  logs.FilterPattern.stringValue('$.msg', '=', 'sweep'),
  logs.FilterPattern.numberValue('$.oldestOpenSeconds', '>=', 0),
);
/** A healthy deletion closes within a sweep or two; after this it is stuck. */
export const SWEEP_STUCK_AFTER = Duration.hours(1);

/**
 * The app's health fixture: a fixed page from the real post renderer, stored
 * at posts/healthchk like any post page (the app stack writes it on every
 * deploy) and served at /healthchk through the same CloudFront function and
 * S3 path. It is not a post. The check must find this exact text in the
 * body, so a redirect or the 404 page can never pass.
 */
export const HEALTH_FIXTURE_PATH = '/healthchk';
export const HEALTH_FIXTURE_TEXT = 'longtweet-health-fixture';

/**
 * The API's deep health route: one DynamoDB read and one S3 HEAD (cached for
 * 10 seconds per Lambda instance), so storage problems fail the check too.
 * Only the deep route answers this marker; plain /api/health does not.
 */
export const API_HEALTH_PATH = '/api/health?deep=1';
export const API_HEALTH_TEXT = '"deep":"ok"';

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
   * and production, as a deploy-time parameter (see `alarmEmailFor`).
   */
  readonly alarmEmail?: string;
  /**
   * The host the health checks call: the custom domain if the stage has one.
   * @default the distribution's cloudfront.net domain
   */
  readonly siteDomainName?: string;
  /**
   * Route 53 health checks on the fixture page and the API health route,
   * with alarms that treat missing data as failing. They are the largest
   * fixed cost of a small stage (docs/cost.md), so the stage config turns
   * them on for production only.
   * @default true
   */
  readonly healthChecks?: boolean;
  /**
   * Alarms on the scheduled deletion sweep, from its log line.
   * @default true
   */
  readonly deletionSweep?: boolean;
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
/** The sweep runs every 15 minutes. */
const SWEEP_PERIOD = Duration.minutes(15);

export class Monitoring extends Construct {
  /** Alarm and budget notifications go here. */
  public readonly topic: sns.Topic;
  /** Every alarm, keyed by its id (such as lambda-errors). */
  public readonly alarms: Record<string, cloudwatch.Alarm> = {};
  public readonly dashboard: cloudwatch.Dashboard;
  public readonly budget?: budgets.CfnBudget;
  /** Successful publishes, counted from the Lambda logs. */
  public readonly publishesMetric: cloudwatch.Metric;
  /** Deletion sweep metrics from the log line; unset when deletionSweep is off. */
  public readonly sweepFailuresMetric?: cloudwatch.Metric;
  public readonly sweepOldestOpenMetric?: cloudwatch.Metric;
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
    if (props.deletionSweep ?? true) {
      const failures = new logs.MetricFilter(this, 'SweepFailuresFilter', {
        logGroup,
        filterPattern: SWEEP_FAILURE_FILTER_PATTERN,
        metricNamespace: `LongTweet/${props.stage}`,
        metricName: 'SweepFailures',
        metricValue: '1',
        unit: cloudwatch.Unit.COUNT,
      });
      const oldestOpen = new logs.MetricFilter(this, 'SweepOldestOpenFilter', {
        logGroup,
        filterPattern: SWEEP_REPORT_FILTER_PATTERN,
        metricNamespace: `LongTweet/${props.stage}`,
        metricName: 'SweepOldestOpenSeconds',
        metricValue: '$.oldestOpenSeconds',
        unit: cloudwatch.Unit.SECONDS,
      });
      this.sweepFailuresMetric = failures.metric({
        statistic: cloudwatch.Stats.SUM,
        period: SWEEP_PERIOD,
        label: 'Failed sweep runs',
      });
      this.sweepOldestOpenMetric = oldestOpen.metric({
        statistic: cloudwatch.Stats.MAXIMUM,
        period: SWEEP_PERIOD,
        label: 'Oldest open deletion (s)',
      });
      specs.push(...sweepAlarmSpecs(this.sweepFailuresMetric, this.sweepOldestOpenMetric));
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
    const host = props.siteDomainName ?? props.distribution.distributionDomainName;
    const check = (id: string, path: string, searchString: string) => {
      const healthCheck = new route53.CfnHealthCheck(this, `HealthCheck-${id}`, {
        healthCheckConfig: {
          // HTTPS and a 2xx or 3xx is not enough: the body must contain the
          // expected text, so a redirect or an error page fails the check.
          type: 'HTTPS_STR_MATCH',
          searchString,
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
        title: 'Reads: the health fixture page is failing through CloudFront for 2 minutes',
        metric: check('site-health-check', HEALTH_FIXTURE_PATH, HEALTH_FIXTURE_TEXT),
        threshold: 1,
        comparisonOperator: LT,
        evaluationPeriods: 2,
        datapointsToAlarm: 2,
        treatMissingData: BREACHING,
        reason:
          'Route 53 reads the health fixture page through CloudFront, the routing function and S3 (the path post pages take) every 30 seconds from 3 regions; the body must contain the fixture text. This fires on a full outage or a broken bucket policy at any traffic level, which the rate alarms cannot. Missing data counts as failing.',
      },
      {
        id: 'api-health-check',
        title: 'Writes: the deep API health check is failing through CloudFront for 2 minutes',
        metric: check('api-health-check', API_HEALTH_PATH, API_HEALTH_TEXT),
        threshold: 1,
        comparisonOperator: LT,
        evaluationPeriods: 2,
        datapointsToAlarm: 2,
        treatMissingData: BREACHING,
        reason:
          'Route 53 calls GET /api/health?deep=1 through CloudFront, API Gateway and the Lambda every 30 seconds from 3 regions; the Lambda reads DynamoDB and S3 and must answer "deep":"ok". Sign-in and publishing are down when this fails, even if nobody is trying. Missing data counts as failing.',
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
            width: 8,
            height: h,
            left: healthMetrics,
            leftYAxis: { min: 0, max: 1 },
          })
        : new cloudwatch.TextWidget({
            width: 8,
            height: h,
            markdown: '### Health checks\nHealth checks are off for this stage.',
          }),
      this.sweepFailuresMetric && this.sweepOldestOpenMetric
        ? new cloudwatch.GraphWidget({
            title: 'Deletion sweep: failed runs and oldest open deletion',
            width: 8,
            height: h,
            left: [this.sweepFailuresMetric],
            right: [this.sweepOldestOpenMetric],
            leftYAxis: { min: 0 },
            rightYAxis: { min: 0 },
            rightAnnotations: [
              {
                value: SWEEP_STUCK_AFTER.toSeconds(),
                label: 'stuck',
                color: cloudwatch.Color.RED,
              },
            ],
          })
        : new cloudwatch.TextWidget({
            width: 8,
            height: h,
            markdown: '### Deletion sweep\nDeletion sweep alarms are off for this stage.',
          }),
      new cloudwatch.GraphWidget({
        title: 'DynamoDB: throttled requests by operation',
        width: 8,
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

/**
 * Alarms on the deletion sweep. A deletion that never finishes is a broken
 * promise to the person who asked, and nobody else would notice.
 */
export function sweepAlarmSpecs(
  failures: cloudwatch.Metric,
  oldestOpen: cloudwatch.Metric,
): AlarmSpec[] {
  const GTE = cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD;
  const stuckSeconds = SWEEP_STUCK_AFTER.toSeconds();
  return [
    {
      id: 'deletion-sweep-failures',
      title: 'Deletion sweep: failed in 2 of the last 3 fifteen-minute periods',
      metric: failures.with({ statistic: cloudwatch.Stats.SUM, period: SWEEP_PERIOD }),
      threshold: 1,
      comparisonOperator: GTE,
      evaluationPeriods: 3,
      datapointsToAlarm: 2,
      reason:
        'The sweep runs every 15 minutes and logs at level "error" when a deletion job or a stale publish cleanup failed, or when it could not run at all. One failed run can be a blip the next run fixes; failing in two periods out of three means account deletions, or the cleanup of publishes that never finished, are not completing.',
    },
    {
      id: 'deletion-sweep-stuck',
      title: `Deletion sweep: a deletion open for over ${SWEEP_STUCK_AFTER.toHours()} hour`,
      metric: oldestOpen.with({ statistic: cloudwatch.Stats.MAXIMUM, period: SWEEP_PERIOD }),
      threshold: stuckSeconds,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      // One report is enough: the deletion may close before the next one.
      evaluationPeriods: 1,
      datapointsToAlarm: 1,
      // A period without a report keeps the current state instead of
      // clearing it. No reports at all is deletion-sweep-no-report's job.
      // An OK only means the latest report saw no job open over the hour (a
      // sweep sees up to 100 jobs), so the runbook checks the table.
      treatMissingData: cloudwatch.TreatMissingData.IGNORE,
      reason:
        'A healthy deletion closes within a sweep or two, so one still open after an hour is stuck even if no run failed. A single sweep report over the hour fires it. An OK only means the latest report saw no job open over an hour, not that this deletion closed: check the table before closing (runbook).',
    },
    {
      id: 'deletion-sweep-no-report',
      title: 'Deletion sweep: no sweep report for an hour',
      metric: new cloudwatch.MathExpression({
        // reports: sweep reports in each fifteen-minute period. A period with
        // none has no datapoint; FILL makes it an explicit 0, so an older
        // successful report can never stand in for the empty periods.
        expression: 'FILL(reports, 0)',
        usingMetrics: {
          reports: oldestOpen.with({
            statistic: cloudwatch.Stats.SAMPLE_COUNT,
            period: SWEEP_PERIOD,
          }),
        },
        period: SWEEP_PERIOD,
        label: 'Sweep reports',
      }),
      threshold: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
      // Four fifteen-minute periods in a row, so a run that lands late in
      // its period, or a period still in progress, does not fire it.
      evaluationPeriods: 4,
      datapointsToAlarm: 4,
      // And if the expression returns nothing at all (no report ever).
      treatMissingData: cloudwatch.TreatMissingData.BREACHING,
      reason:
        'The heartbeat. Every sweep that runs reports, every 15 minutes. No report for an hour means the schedule is off, the function fails before it logs, or the table is unreachable, and deletions are not being finished; missing data counts as failing. It fires once right after a stage is first created, until the first sweep reports.',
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
    readonly healthChecks?: boolean;
    readonly domain?: { readonly name: string };
  };
  readonly fn: lambda.IFunction;
  readonly logGroup: logs.ILogGroup;
  readonly api: apigwv2.IHttpApi;
  readonly table: dynamodb.ITable;
  readonly bucket: s3.IBucket;
  readonly distribution: cloudfront.IDistribution;
  readonly ownerDb?: { readonly alarms: readonly cloudwatch.Alarm[] };
}

const EMAIL_PATTERN = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/** Name of the CloudFormation parameter that carries the alarm email. */
export const ALARM_EMAIL_PARAMETER = 'AlarmEmail';

/**
 * The alarm email for a stage. It is never committed (this repository is
 * public), never written into a synthesized template in CI, and never in a
 * build artifact.
 *
 * Staging and production take it as a NoEcho CloudFormation parameter with
 * no default, so the deploy step passes it (`--parameters AlarmEmail=...`,
 * from a GitHub environment secret) and a deploy without it fails: alarms can
 * never be created with nobody to tell. Synthesizing needs nothing. For a
 * deploy from a laptop, LONGTWEET_ALARM_EMAIL or `-c alarmEmail=...` becomes
 * the parameter's default in that local template only.
 *
 * Other stages (personal dev stacks) use the email if one is given.
 */
export function alarmEmailFor(
  stack: Stack,
  stage: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const fromContext: unknown = stack.node.tryGetContext('alarmEmail');
  const email =
    (typeof fromContext === 'string' && fromContext.trim()) ||
    env.LONGTWEET_ALARM_EMAIL?.trim() ||
    undefined;
  if (email !== undefined && !EMAIL_PATTERN.test(email)) {
    throw new Error(`Monitoring: the alarm email for ${stage} is not an email address.`);
  }
  if (!ALARM_EMAIL_REQUIRED_STAGES.includes(stage)) return email;
  const parameter = new CfnParameter(stack, ALARM_EMAIL_PARAMETER, {
    type: 'String',
    noEcho: true,
    description: `Where Long Tweet ${stage} alarm and budget emails go. Required.`,
    allowedPattern: EMAIL_PATTERN.source,
    constraintDescription: 'must be an email address',
    ...(email !== undefined ? { default: email } : {}),
  });
  return parameter.valueAsString;
}

/**
 * Adds monitoring to an app stack from its stage config. The CDK app wires it
 * in one line: `new LongTweetStack(app, id, { ..., monitoring: monitorStack })`.
 */
export function monitorStack(stack: MonitoredStack): Monitoring {
  const { config } = stack;
  const monitoring = new Monitoring(stack, 'Monitoring', {
    stage: config.stage,
    fn: stack.fn,
    logGroup: stack.logGroup,
    api: stack.api,
    table: stack.table,
    bucket: stack.bucket,
    distribution: stack.distribution,
    alarmEmail: alarmEmailFor(Stack.of(stack), config.stage),
    monthlyBudgetUsd: config.monthlyBudgetUsd,
    cloudFrontAdditionalMetrics: config.cloudFrontAdditionalMetrics ?? false,
    // Off unless the stage turns them on (production does).
    healthChecks: config.healthChecks ?? false,
    siteDomainName: config.domain?.name,
  });
  for (const alarm of stack.ownerDb?.alarms ?? []) {
    const action = new cwActions.SnsAction(monitoring.topic);
    alarm.addAlarmAction(action);
    alarm.addOkAction(action);
  }
  return monitoring;
}

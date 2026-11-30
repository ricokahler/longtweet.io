import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CustomResource, Duration, Fn, RemovalPolicy } from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as sources from 'aws-cdk-lib/aws-lambda-event-sources';
import { NodejsFunction, type NodejsFunctionProps } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { Provider } from 'aws-cdk-lib/custom-resources';
import { Construct } from 'constructs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SOURCE = 'src/server/owner-db';
const DATABASE = 'longtweet_owner';

interface OwnerDatabaseProps {
  stage: string;
  table: dynamodb.Table;
  destroy: boolean;
}

export function ownerFunction(
  scope: Construct,
  id: string,
  stage: string,
  entry: string,
  props: NodejsFunctionProps = {},
) {
  const fnName = `LongTweet-${stage}-${id}`;
  const logGroup = new logs.LogGroup(scope, id + 'Logs', {
    logGroupName: `/aws/lambda/${fnName}`,
    retention: logs.RetentionDays.ONE_MONTH,
    removalPolicy: RemovalPolicy.DESTROY,
  });
  const role = new iam.Role(scope, id + 'Role', {
    assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
  });
  role.addToPolicy(
    new iam.PolicyStatement({
      actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
      resources: [logGroup.logGroupArn, `${logGroup.logGroupArn}:*`],
    }),
  );
  return new NodejsFunction(scope, id, {
    functionName: fnName,
    entry: `${ROOT}${entry}`,
    runtime: lambda.Runtime.NODEJS_24_X,
    architecture: lambda.Architecture.ARM_64,
    handler: 'handler',
    projectRoot: ROOT,
    depsLockFilePath: `${ROOT}package-lock.json`,
    memorySize: 512,
    timeout: Duration.seconds(25),
    bundling: { target: 'node24', minify: true, externalModules: [] },
    ...props,
    logGroup,
    role,
  });
}

/** The owner database and its asynchronous input. Public resources never import this connection. */
export class OwnerDatabase extends Construct {
  readonly cluster: rds.DatabaseCluster;
  readonly queue: sqs.Queue;
  readonly schema: CustomResource;
  readonly connection: { OWNER_CLUSTER_ARN: string; OWNER_SECRET_ARN: string };

  constructor(scope: Construct, id: string, { stage, table, destroy }: OwnerDatabaseProps) {
    super(scope, id);
    const production = stage === 'production';
    const prefix = `LongTweet-${stage}`;
    const dbName = prefix.toLowerCase() + '-owner';
    // Select zones in CloudFormation. Starting from a Vpc L2 also reads the
    // stack's AZ context, even with explicit zones, which needs AWS at synth.
    const zones = [Fn.select(0, Fn.getAzs()), Fn.select(1, Fn.getAzs())];
    const vpc = new ec2.CfnVPC(this, 'Network', {
      cidrBlock: '10.44.0.0/16',
      enableDnsSupport: true,
      enableDnsHostnames: true,
    });
    const routeTable = new ec2.CfnRouteTable(this, 'IsolatedRoutes', { vpcId: vpc.ref });
    const subnetIds = zones.map((availabilityZone, index) => {
      const subnet = new ec2.CfnSubnet(this, `Subnet${index + 1}`, {
        vpcId: vpc.ref,
        availabilityZone,
        cidrBlock: `10.44.${index}.0/24`,
        mapPublicIpOnLaunch: false,
      });
      new ec2.CfnSubnetRouteTableAssociation(this, `IsolatedSubnetRoute${index + 1}`, {
        subnetId: subnet.ref,
        routeTableId: routeTable.ref,
      });
      return subnet.ref;
    });
    const network = ec2.Vpc.fromVpcAttributes(this, 'IsolatedNetwork', {
      vpcId: vpc.ref,
      availabilityZones: zones,
      isolatedSubnetIds: subnetIds,
      isolatedSubnetRouteTableIds: subnetIds.map(() => routeTable.ref),
    });
    const subnets = new rds.SubnetGroup(this, 'Subnets', {
      vpc: network,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      subnetGroupName: dbName,
      description: 'Isolated subnets for the owner database',
    });
    const securityGroup = new ec2.SecurityGroup(this, 'SecurityGroup', {
      vpc: network,
      allowAllOutbound: false,
      description: 'Owner database uses the RDS Data API',
    });
    const removal = production
      ? RemovalPolicy.SNAPSHOT
      : destroy
        ? RemovalPolicy.DESTROY
        : RemovalPolicy.RETAIN;
    this.cluster = new rds.DatabaseCluster(this, 'Cluster', {
      engine: rds.DatabaseClusterEngine.auroraPostgres({
        version: rds.AuroraPostgresEngineVersion.VER_16_13,
      }),
      writer: rds.ClusterInstance.serverlessV2('Writer', {
        publiclyAccessible: false,
        instanceIdentifier: dbName,
      }),
      clusterIdentifier: dbName,
      defaultDatabaseName: DATABASE,
      credentials: rds.Credentials.fromGeneratedSecret('longtweet', {
        secretName: `${prefix}-owner-database`,
      }),
      vpc: network,
      subnetGroup: subnets,
      securityGroups: [securityGroup],
      enableDataApi: true,
      serverlessV2MinCapacity: 0,
      serverlessV2MaxCapacity: 2,
      serverlessV2AutoPauseDuration: Duration.minutes(5),
      storageEncrypted: true,
      deletionProtection: production,
      removalPolicy: removal,
      backup: { retention: Duration.days(production ? 14 : 7) },
      copyTagsToSnapshot: true,
    });
    const secret = this.cluster.secret;
    if (!secret) throw new Error('Expected the owner database secret');
    secret.applyRemovalPolicy(removal === RemovalPolicy.SNAPSHOT ? RemovalPolicy.RETAIN : removal);
    this.connection = {
      OWNER_CLUSTER_ARN: this.cluster.clusterArn,
      OWNER_SECRET_ARN: secret.secretArn,
    };

    const schemaFn = ownerFunction(this, 'OwnerSchema', stage, `${SOURCE}/migrate.ts`, {
      environment: this.connection,
      timeout: Duration.minutes(2),
      bundling: {
        target: 'node24',
        minify: true,
        externalModules: [],
        commandHooks: {
          beforeInstall: () => [],
          beforeBundling: () => [],
          afterBundling: (input, output) => [
            `cp -R "${input}/${SOURCE}/migrations" "${output}/migrations"`,
          ],
        },
      },
    });
    this.grant(schemaFn, ['BeginTransaction', 'CommitTransaction', 'RollbackTransaction']);
    const frameworkLogs = new logs.LogGroup(this, 'SchemaProviderLogs', {
      logGroupName: `/aws/lambda/${prefix}-OwnerSchemaProvider`,
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const frameworkRole = new iam.Role(this, 'SchemaProviderRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
    });
    frameworkRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
        resources: [frameworkLogs.logGroupArn, `${frameworkLogs.logGroupArn}:*`],
      }),
    );
    const provider = new Provider(this, 'SchemaProvider', {
      onEventHandler: schemaFn,
      frameworkOnEventRole: frameworkRole,
      logGroup: frameworkLogs,
      providerFunctionName: `${prefix}-OwnerSchemaProvider`,
    });
    const digest = createHash('sha256');
    for (const name of readdirSync(`${ROOT}${SOURCE}/migrations`).sort()) {
      digest.update(name).update(readFileSync(`${ROOT}${SOURCE}/migrations/${name}`));
    }
    this.schema = new CustomResource(this, 'Schema', {
      serviceToken: provider.serviceToken,
      properties: { Migrations: digest.digest('hex') },
    });
    this.schema.node.addDependency(this.cluster);

    const deadLetter = (suffix: string) =>
      new sqs.Queue(this, suffix, {
        queueName: `${prefix}-${suffix}`,
        encryption: sqs.QueueEncryption.SQS_MANAGED,
        enforceSSL: true,
        retentionPeriod: Duration.days(14),
      });
    const ingestDLQ = deadLetter('owner-ingest-dlq');
    const relayDLQ = deadLetter('owner-stream-dlq');
    this.queue = new sqs.Queue(this, 'IngestQueue', {
      queueName: `${prefix}-owner-ingest`,
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: Duration.days(14),
      visibilityTimeout: Duration.minutes(3),
      deadLetterQueue: { queue: ingestDLQ, maxReceiveCount: 1000 },
    });
    for (const [suffix, queue] of [
      ['owner-ingest-dead-letter', ingestDLQ],
      ['owner-stream-dead-letter', relayDLQ],
    ] as const) {
      new cloudwatch.Alarm(this, suffix, {
        alarmName: `${prefix}-${suffix}`,
        metric: queue.metricApproximateNumberOfMessagesVisible({ period: Duration.minutes(1) }),
        threshold: 1,
        evaluationPeriods: 1,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      });
    }

    const relay = ownerFunction(this, 'OwnerStream', stage, `${SOURCE}/queue.ts`, {
      environment: { OWNER_INGEST_QUEUE_URL: this.queue.queueUrl },
    });
    relay.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['sqs:SendMessage'],
        resources: [this.queue.queueArn],
      }),
    );
    relay.addEventSource(
      new sources.DynamoEventSource(table, {
        startingPosition: lambda.StartingPosition.TRIM_HORIZON,
        batchSize: 100,
        bisectBatchOnError: true,
        retryAttempts: 10,
        onFailure: new sources.SqsDlq(relayDLQ),
        filters: [
          lambda.FilterCriteria.filter({ dynamodb: { Keys: { pk: { S: ['posts', 'users'] } } } }),
        ],
      }),
    );
    const ingest = ownerFunction(this, 'OwnerIngest', stage, `${SOURCE}/ingest.ts`, {
      environment: this.connection,
    });
    this.grant(ingest);
    ingest.addEventSource(
      new sources.SqsEventSource(this.queue, {
        batchSize: 100,
        maxBatchingWindow: Duration.seconds(5),
        maxConcurrency: 2,
        reportBatchItemFailures: true,
      }),
    );
    ingest.node.addDependency(this.schema);
    new events.Rule(this, 'DailyRollup', {
      ruleName: `${prefix}-owner-rollup`,
      schedule: events.Schedule.cron({ hour: '3', minute: '0' }),
      targets: [
        new targets.LambdaFunction(ingest, {
          event: events.RuleTargetInput.fromObject({ maintenance: true }),
          retryAttempts: 2,
        }),
      ],
    });
  }

  grant(fn: NodejsFunction, extra: string[] = []) {
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['ExecuteStatement', ...extra].map((action) => `rds-data:${action}`),
        resources: [this.connection.OWNER_CLUSTER_ARN],
      }),
    );
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['secretsmanager:GetSecretValue'],
        resources: [this.connection.OWNER_SECRET_ARN],
      }),
    );
  }
}

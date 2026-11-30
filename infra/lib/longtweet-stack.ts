import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Aws, CfnOutput, Duration, RemovalPolicy, Stack, Tags, type StackProps } from 'aws-cdk-lib';
import * as apigw from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as events from 'aws-cdk-lib/aws-events';
import * as eventTargets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as targets from 'aws-cdk-lib/aws-route53-targets';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3assets from 'aws-cdk-lib/aws-s3-assets';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as cr from 'aws-cdk-lib/custom-resources';
import type { Construct } from 'constructs';
import { PRODUCTION_STAGE, type StageConfig } from '../config';
import { renderHealthFixture } from '../../src/shared/render/health-fixture';
import { renderNotFoundPage } from '../../src/shared/render/not-found-page';
import { HEALTH_FIXTURE_KEY } from '../../src/shared/routing';
import { OwnerDatabase, ownerFunction } from './owner-database';
import { viewerRequestCode, viewerResponseCode } from './edge-functions';
import {
  APP_PREFIX,
  ADMIN_SESSION_COOKIE,
  CONTENT_PREFIX,
  EXPORTS_PREFIX,
  ORIGIN_SECRET_HEADER,
  POST_CACHE_CONTROL,
  POSTS_PREFIX,
  RESPONSE_SECURITY_HEADERS,
  ssmPrefix,
} from '../../src/shared/constants';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

/** Physical id of the health fixture custom resource. It must never depend on the page. */
export const HEALTH_FIXTURE_RESOURCE_ID = 'longtweet-health-fixture-page';

/** Tag key on every resource, with the stage name as value. */
export const STAGE_TAG = 'longtweet:stage';

export interface LongTweetStackProps extends StackProps {
  readonly config: StageConfig;
  /** Built single-page app (the output of `npm run build`). */
  readonly webAssetsDir?: string;
  /**
   * Hook for extra constructs that attach to this stack's resources, such as
   * monitoring: `monitoring: (stack) => new Monitoring(stack, 'Monitoring', { ... })`.
   * Called at the end of the constructor, so every public prop is set.
   */
  readonly monitoring?: (stack: LongTweetStack) => void;
}

/**
 * One Long Tweet stage: on-demand static site generation on AWS.
 *
 * Writers call the API (CloudFront /api/* -> API Gateway -> Lambda), which
 * renders each post once into a static page in S3. Readers only ever hit
 * CloudFront and S3; no code runs when someone reads a post.
 */
export class LongTweetStack extends Stack {
  readonly config: StageConfig;
  /** The API Lambda (Hono app). */
  readonly fn: NodejsFunction;
  readonly admin: NodejsFunction;
  readonly ownerDb: OwnerDatabase;
  /** HTTP API in front of the Lambda, reached through CloudFront /api/*. */
  readonly api: apigw.HttpApi;
  /** Accounts, sessions, the post index and rate-limit counters. */
  readonly table: dynamodb.Table;
  /** Private site bucket: app/ (SPA), posts/ (pages), content/ (post bodies). */
  readonly bucket: s3.Bucket;
  readonly distribution: cloudfront.Distribution;
  /** The public URL of the site, for example https://d1234.cloudfront.net. */
  readonly siteUrl: string;
  readonly logGroup: logs.LogGroup;
  /** The role the site deployment runs with (writes under app/ only). */
  readonly siteDeployRole: iam.Role;
  /** The role that writes the uptime fixture (posts/healthchk only). */
  readonly healthFixtureRole: iam.Role;

  constructor(scope: Construct, id: string, props: LongTweetStackProps) {
    // Production cannot be deleted by accident: CloudFormation refuses to
    // delete a stack with termination protection.
    super(scope, id, {
      ...props,
      terminationProtection: props.terminationProtection ?? props.config.stage === PRODUCTION_STAGE,
    });
    const { config } = props;
    this.config = config;
    const stage = config.stage;
    // Mapping IDs are assigned at creation. Authorize them by function ARN
    // and omit inherited tags so the deploy role cannot tag unrelated mappings.
    const tagOptions = {
      excludeResourceTypes: ['aws:cdk:stack', 'AWS::Lambda::EventSourceMapping'],
    };
    Tags.of(this).add(STAGE_TAG, stage, tagOptions);
    Tags.of(this).add('project', 'longtweet', tagOptions);
    Tags.of(this).add('stage', stage, tagOptions);
    const destroy = config.removalPolicy === 'destroy' && stage !== PRODUCTION_STAGE;
    const removalPolicy = destroy ? RemovalPolicy.DESTROY : RemovalPolicy.RETAIN;
    const webAssetsDir = props.webAssetsDir ?? `${REPO_ROOT}dist/client`;
    if (!existsSync(`${webAssetsDir}/index.html`)) {
      throw new Error(`No built web app at ${webAssetsDir}. Run "npm run build" first.`);
    }

    // Storage ---------------------------------------------------------------

    this.bucket = new s3.Bucket(this, 'SiteBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      removalPolicy,
      autoDeleteObjects: destroy,
      lifecycleRules: [
        // Versioning protects against accidental overwrites. Old versions,
        // including deleted posts, are purged after 30 days.
        { id: 'expire-old-versions', noncurrentVersionExpiration: Duration.days(30) },
        { id: 'abort-incomplete-uploads', abortIncompleteMultipartUploadAfter: Duration.days(7) },
        { id: 'clean-delete-markers', expiredObjectDeleteMarker: true },
        // "Download all" archives are only needed for a few minutes.
        {
          id: 'expire-exports',
          prefix: EXPORTS_PREFIX,
          expiration: Duration.days(1),
          noncurrentVersionExpiration: Duration.days(1),
        },
      ],
    });

    this.table = new dynamodb.Table(this, 'Table', {
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      stream: dynamodb.StreamViewType.NEW_AND_OLD_IMAGES,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      timeToLiveAttribute: 'ttl',
      encryption: dynamodb.TableEncryption.AWS_MANAGED,
      deletionProtection: !destroy,
      removalPolicy,
    });

    // API -------------------------------------------------------------------

    this.logGroup = new logs.LogGroup(this, 'ApiLogs', {
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: destroy ? RemovalPolicy.DESTROY : RemovalPolicy.RETAIN,
    });

    const prefix = ssmPrefix(stage);
    const knownSiteUrl = config.domain ? `https://${config.domain.name}` : undefined;

    // CloudFront sends this secret to API Gateway on every request, and the
    // Lambda rejects requests without it, so the API cannot be called around
    // CloudFront (which is what makes CloudFront-Viewer-Address trustworthy).
    const originSecret = new secretsmanager.Secret(this, 'OriginSecret', {
      description: `Long Tweet ${stage}: shared secret between CloudFront and the API`,
      generateSecretString: { passwordLength: 48, excludePunctuation: true },
      removalPolicy: destroy ? RemovalPolicy.DESTROY : RemovalPolicy.RETAIN,
    });

    // Seals the X sign-in state in the browser (AES-256-GCM), so OAuth request
    // token secrets never touch the database or its backups.
    const stateSecret = new secretsmanager.Secret(this, 'StateSecret', {
      description: `Long Tweet ${stage}: key material for sealed sign-in state`,
      generateSecretString: { passwordLength: 64, excludePunctuation: true },
      removalPolicy: destroy ? RemovalPolicy.DESTROY : RemovalPolicy.RETAIN,
    });

    const adminEnrollment = new secretsmanager.Secret(this, 'AdminEnrollmentSecret', {
      secretName: `LongTweet-${stage}-admin-enrollment`,
      description: `Long Tweet ${stage}: one-time owner passkey enrollment token`,
      generateSecretString: { passwordLength: 48, excludePunctuation: true },
      removalPolicy: destroy ? RemovalPolicy.DESTROY : RemovalPolicy.RETAIN,
    });
    const billingView = config.adminCostExplorer
      ? (config.adminCostBillingViewArn ??
        `arn:${Aws.PARTITION}:billing::${Aws.ACCOUNT_ID}:billingview/primary`)
      : undefined;

    // An explicit role: no AWS managed policies, logs only to its own group.
    const apiRole = new iam.Role(this, 'ApiRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: `Long Tweet API (${stage})`,
    });
    apiRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'OwnLogs',
        actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
        resources: [this.logGroup.logGroupArn, `${this.logGroup.logGroupArn}:*`],
      }),
    );

    this.fn = new NodejsFunction(this, 'ApiFunction', {
      entry: `${REPO_ROOT}src/server/lambda.ts`,
      handler: 'handler',
      projectRoot: REPO_ROOT,
      depsLockFilePath: `${REPO_ROOT}package-lock.json`,
      runtime: lambda.Runtime.NODEJS_24_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 1024,
      // Account deletion waits PUBLISH_GRACE_MS (30 s) for in-flight
      // publishes; keep the timeout well below that.
      timeout: Duration.seconds(15),
      role: apiRole,
      logGroup: this.logGroup,
      description: `Long Tweet API (${stage})`,
      environment: {
        STAGE: stage,
        TABLE_NAME: this.table.tableName,
        BUCKET_NAME: this.bucket.bucketName,
        SSM_PREFIX: prefix,
        ORIGIN_SECRET_ARN: originSecret.secretArn,
        STATE_SECRET_ARN: stateSecret.secretArn,
        SITE_NAME: config.siteName,
        SIGNUPS: config.signups,
        ...(knownSiteUrl ? { SITE_URL: knownSiteUrl } : {}),
        NODE_OPTIONS: '--enable-source-maps',
      },
      bundling: {
        target: 'node24',
        minify: true,
        sourceMap: true,
        sourcesContent: false,
        // Bundle the AWS SDK too, so the Lambda runs the exact versions we test.
        externalModules: [],
      },
    });

    // Least privilege: only this table, only posts/, content/ and exports/
    // objects, only this stage's parameters and origin secret.
    this.fn.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'Table',
        // TransactWriteItems is authorized item by item: PutItem, DeleteItem
        // and, for its condition checks, ConditionCheckItem.
        actions: [
          'dynamodb:GetItem',
          'dynamodb:PutItem',
          'dynamodb:UpdateItem',
          'dynamodb:DeleteItem',
          'dynamodb:ConditionCheckItem',
          'dynamodb:Query',
        ],
        resources: [this.table.tableArn],
      }),
    );
    this.fn.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'PostObjects',
        actions: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject'],
        resources: [
          this.bucket.arnForObjects(`${POSTS_PREFIX}*`),
          this.bucket.arnForObjects(`${CONTENT_PREFIX}*`),
        ],
      }),
    );
    // For one purpose only: telling a missing key from a forbidden one. S3
    // answers 403 instead of 404 for a missing key unless the caller may list
    // the bucket, so on a 403 the API lists exactly that key (Prefix = key,
    // one result). The s3:prefix condition limits listing to the API's own
    // prefixes; key names there are nothing it could not read from the table.
    this.fn.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'TellMissingFromForbidden',
        actions: ['s3:ListBucket'],
        resources: [this.bucket.bucketArn],
        conditions: {
          StringLike: {
            's3:prefix': [`${POSTS_PREFIX}*`, `${CONTENT_PREFIX}*`, `${EXPORTS_PREFIX}*`],
          },
        },
      }),
    );
    this.fn.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'ExportArchives',
        actions: ['s3:PutObject', 's3:GetObject'],
        resources: [this.bucket.arnForObjects(`${EXPORTS_PREFIX}*`)],
      }),
    );
    this.fn.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'StageSecrets',
        actions: ['secretsmanager:GetSecretValue'],
        resources: [originSecret.secretArn, stateSecret.secretArn],
      }),
    );
    this.fn.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'StageParameters',
        actions: ['ssm:GetParameters'],
        resources: [
          `arn:${Aws.PARTITION}:ssm:${Aws.REGION}:${Aws.ACCOUNT_ID}:parameter${prefix}/*`,
        ],
      }),
    );

    this.ownerDb = new OwnerDatabase(this, 'OwnerDatabase', { stage, table: this.table });
    this.admin = ownerFunction(this, 'OwnerApi', stage, 'src/server/admin/lambda.ts', {
      environment: {
        ...this.ownerDb.adminConnection,
        STAGE: stage,
        TABLE_NAME: this.table.tableName,
        RUNTIME_PARAMETER: `${prefix}/runtime`,
        ORIGIN_SECRET_ARN: originSecret.secretArn,
        ADMIN_ENROLLMENT_SECRET_ARN: adminEnrollment.secretArn,
        ...(billingView ? { ADMIN_BILLING_VIEW_ARN: billingView } : {}),
      },
    });
    this.admin.node.addDependency(this.ownerDb.schema);
    this.ownerDb.grantAdmin(this.admin);
    this.admin.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['secretsmanager:GetSecretValue'],
        resources: [originSecret.secretArn, adminEnrollment.secretArn],
      }),
    );
    this.admin.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['ssm:GetParameter'],
        resources: [
          `arn:${Aws.PARTITION}:ssm:${Aws.REGION}:${Aws.ACCOUNT_ID}:parameter${prefix}/runtime`,
        ],
      }),
    );
    this.admin.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['dynamodb:UpdateItem'],
        resources: [this.table.tableArn],
        conditions: {
          'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['ratelimit/admin-auth/*'] },
        },
      }),
    );

    this.admin.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'CloudFrontTraffic',
        actions: ['cloudwatch:GetMetricData'],
        resources: ['*'],
        conditions: { StringEquals: { 'aws:RequestedRegion': 'us-east-1' } },
      }),
    );
    this.admin.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'StageAlarms',
        actions: ['cloudwatch:DescribeAlarms'],
        resources: [
          `arn:${Aws.PARTITION}:cloudwatch:${Aws.REGION}:${Aws.ACCOUNT_ID}:alarm:LongTweet-${stage}-*`,
        ],
        conditions: { StringEquals: { 'aws:ResourceTag/longtweet:stage': stage } },
      }),
    );
    if (billingView) {
      this.admin.addToRolePolicy(
        new iam.PolicyStatement({
          sid: 'StageBillingView',
          actions: ['ce:GetCostAndUsage'],
          resources: [billingView],
          conditions: { StringEquals: { 'aws:RequestedRegion': 'us-east-1' } },
        }),
      );
    }

    // Finishes account deletions whose owner never came back (the work runs
    // from the deletion record, not from a session).
    new events.Rule(this, 'DeletionSweeper', {
      description: `Long Tweet ${stage}: finish pending account deletions`,
      schedule: events.Schedule.rate(Duration.minutes(15)),
      targets: [new eventTargets.LambdaFunction(this.fn, { retryAttempts: 2 })],
    });

    this.api = new apigw.HttpApi(this, 'HttpApi', {
      apiName: `longtweet-${stage}`,
      description: `Long Tweet API (${stage}), reached through CloudFront /api/*`,
      defaultIntegration: new HttpLambdaIntegration('Lambda', this.fn, {
        payloadFormatVersion: apigw.PayloadFormatVersion.VERSION_2_0,
      }),
      createDefaultStage: true,
    });
    const ownerIntegration = new HttpLambdaIntegration('OwnerApiIntegration', this.admin, {
      payloadFormatVersion: apigw.PayloadFormatVersion.VERSION_2_0,
    });
    for (const route of ['/api/admin/{proxy+}', '/api/admin-auth/{proxy+}']) {
      this.api.addRoutes({
        path: route,
        methods: [apigw.HttpMethod.ANY],
        integration: ownerIntegration,
      });
    }
    const defaultStage = this.api.defaultStage?.node.defaultChild as apigw.CfnStage | undefined;
    defaultStage?.addPropertyOverride('DefaultRouteSettings', {
      ThrottlingRateLimit: config.apiThrottle.rateLimit,
      ThrottlingBurstLimit: config.apiThrottle.burstLimit,
    });

    // CDN -------------------------------------------------------------------

    const routerFunction = new cloudfront.Function(this, 'RouterFunction', {
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      comment: 'Routes SPA paths, assets and post ids to S3 keys',
      code: cloudfront.FunctionCode.fromInline(
        viewerRequestCode(renderNotFoundPage(config.siteName)),
      ),
    });
    const postHeadersFunction = new cloudfront.Function(this, 'PostHeadersFunction', {
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      comment: 'Adds X-Robots-Tag noindex to unlisted post pages',
      code: cloudfront.FunctionCode.fromInline(viewerResponseCode()),
    });

    const securityHeaders = new cloudfront.ResponseHeadersPolicy(this, 'SecurityHeaders', {
      comment: 'Long Tweet security headers (page CSPs live in meta tags)',
      securityHeadersBehavior: {
        strictTransportSecurity: {
          accessControlMaxAge: Duration.days(730),
          includeSubdomains: false,
          override: true,
        },
        contentTypeOptions: { override: true },
        frameOptions: { frameOption: cloudfront.HeadersFrameOption.DENY, override: true },
        referrerPolicy: {
          referrerPolicy: cloudfront.HeadersReferrerPolicy.NO_REFERRER,
          override: true,
        },
        contentSecurityPolicy: {
          contentSecurityPolicy: RESPONSE_SECURITY_HEADERS.contentSecurityPolicy,
          override: false,
        },
      },
      customHeadersBehavior: {
        customHeaders: [
          {
            header: 'Permissions-Policy',
            value: RESPONSE_SECURITY_HEADERS.permissionsPolicy,
            override: true,
          },
          {
            header: 'Cross-Origin-Opener-Policy',
            value: 'same-origin',
            override: true,
          },
        ],
      },
      removeHeaders: ['Server'],
    });

    const s3Origin = origins.S3BucketOrigin.withOriginAccessControl(this.bucket);
    const apiOrigin = new origins.HttpOrigin(
      `${this.api.apiId}.execute-api.${Aws.REGION}.${Aws.URL_SUFFIX}`,
      {
        protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY,
        // A CloudFormation dynamic reference, resolved at deploy time.
        customHeaders: { [ORIGIN_SECRET_HEADER]: originSecret.secretValue.unsafeUnwrap() },
      },
    );

    // CloudFront forwards Authorization with all-viewer headers even when
    // caching is disabled. The viewer function supplies a trusted client IP.
    const apiOriginRequestPolicy = new cloudfront.OriginRequestPolicy(this, 'ApiOriginRequest', {
      comment: 'Long Tweet public API: viewer headers and no cookies',
      headerBehavior: cloudfront.OriginRequestHeaderBehavior.denyList(
        'Host',
        'CloudFront-Viewer-Address',
      ),
      queryStringBehavior: cloudfront.OriginRequestQueryStringBehavior.all(),
      cookieBehavior: cloudfront.OriginRequestCookieBehavior.none(),
    });
    const ownerOriginRequestPolicy = new cloudfront.OriginRequestPolicy(
      this,
      'OwnerApiOriginRequest',
      {
        comment: 'Long Tweet owner API: origin check and session cookie',
        headerBehavior: cloudfront.OriginRequestHeaderBehavior.allowList(
          'Content-Type',
          'Origin',
          'Accept',
          'CloudFront-Viewer-Address',
        ),
        queryStringBehavior: cloudfront.OriginRequestQueryStringBehavior.none(),
        cookieBehavior: cloudfront.OriginRequestCookieBehavior.allowList(ADMIN_SESSION_COOKIE),
      },
    );
    const viewerRequest = {
      eventType: cloudfront.FunctionEventType.VIEWER_REQUEST,
      function: routerFunction,
    };
    const viewerResponse = {
      eventType: cloudfront.FunctionEventType.VIEWER_RESPONSE,
      function: postHeadersFunction,
    };
    const ownerHtml = {
      origin: s3Origin,
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
      cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
      responseHeadersPolicy: securityHeaders,
      compress: true,
      functionAssociations: [viewerRequest, viewerResponse],
    };
    const apiBehavior = {
      origin: apiOrigin,
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
      allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
      cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
      responseHeadersPolicy: securityHeaders,
      compress: true,
    };
    const ownerApi = { ...apiBehavior, originRequestPolicy: ownerOriginRequestPolicy };
    const publicApi = { ...apiBehavior, originRequestPolicy: apiOriginRequestPolicy };

    const certificate = config.domain
      ? acm.Certificate.fromCertificateArn(this, 'Certificate', config.domain.certificateArn)
      : undefined;

    this.distribution = new cloudfront.Distribution(this, 'Distribution', {
      comment: `Long Tweet ${stage}`,
      defaultBehavior: {
        origin: s3Origin,
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        responseHeadersPolicy: securityHeaders,
        compress: true,
        functionAssociations: [viewerRequest, viewerResponse],
      },
      additionalBehaviors: {
        '/admin': ownerHtml,
        '/admin/*': ownerHtml,
        '/api/admin/*': ownerApi,
        '/api/admin-auth/*': ownerApi,
        '/api/config': publicApi,
        '/api/health': publicApi,
        '/api/*': {
          ...publicApi,
          functionAssociations: [viewerRequest],
        },
      },
      // S3 answers 403 for keys that do not exist (CloudFront has no
      // ListBucket permission). That covers unknown paths and deleted posts.
      // The API never answers 403, so this mapping cannot hide API errors.
      errorResponses: [
        {
          httpStatus: 403,
          responseHttpStatus: 404,
          responsePagePath: `/${APP_PREFIX}404.html`,
          ttl: Duration.seconds(0),
        },
        ...[400, 404, 405, 414, 416, 500, 501, 502, 503, 504].map((httpStatus) => ({
          httpStatus,
          ttl: Duration.seconds(0),
        })),
      ],
      priceClass: cloudfront.PriceClass[priceClassKey(config.priceClass)],
      httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
      enableIpv6: true,
      // No access logs: Long Tweet does not track readers.
      enableLogging: false,
      // TLS 1.2+ applies with a custom certificate; the default cloudfront.net
      // certificate has a fixed policy.
      ...(config.domain && certificate
        ? {
            domainNames: [config.domain.name],
            certificate,
            minimumProtocolVersion: cloudfront.SecurityPolicyProtocol.TLS_V1_2_2021,
          }
        : {}),
    });

    this.siteUrl = knownSiteUrl ?? `https://${this.distribution.distributionDomainName}`;

    // CloudFront may read the SPA and the post pages, never post bodies or exports.
    this.bucket.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'DenyCloudFrontContent',
        effect: iam.Effect.DENY,
        principals: [new iam.ServicePrincipal('cloudfront.amazonaws.com')],
        actions: ['s3:GetObject'],
        resources: [
          this.bucket.arnForObjects(`${CONTENT_PREFIX}*`),
          this.bucket.arnForObjects(`${EXPORTS_PREFIX}*`),
        ],
      }),
    );

    // Invalidate /{id} on delete, like the 2020 code. This policy is separate
    // from the function's default policy so the function does not depend on
    // the distribution (which depends on the API, which depends on the function).
    new iam.Policy(this, 'InvalidatePolicy', {
      roles: [apiRole],
      statements: [
        new iam.PolicyStatement({
          sid: 'InvalidateDeletedPosts',
          actions: ['cloudfront:CreateInvalidation'],
          resources: [this.distribution.distributionArn],
        }),
      ],
    });

    // Values only known after the distribution exists, read by the Lambda at
    // cold start (an environment variable would create a dependency cycle).
    new ssm.StringParameter(this, 'RuntimeParameter', {
      parameterName: `${prefix}/runtime`,
      description: 'Long Tweet runtime settings written by CDK',
      stringValue: Stack.of(this).toJsonString({
        siteUrl: this.siteUrl,
        distributionId: this.distribution.distributionId,
      }),
    });

    // Site deploys ----------------------------------------------------------
    // The deployment Lambda gets its own explicit role, made immutable so CDK
    // cannot widen it: read its two source zips, write and delete objects
    // under app/ only, list only the app/ prefix, invalidate only this
    // distribution, and write only its own logs.
    //
    // Hashed assets (app/assets/) are never pruned, so a browser still
    // running the previous version keeps loading its chunks during and after
    // a deploy. Only the unhashed files (index.html, 404.html, ...) are
    // replaced and pruned. Old assets are small; delete them by hand if they
    // ever matter (see the README).

    const assetsZip = new s3assets.Asset(this, 'WebAssetsZip', { path: `${webAssetsDir}/assets` });
    const shellZip = new s3assets.Asset(this, 'WebShellZip', {
      path: webAssetsDir,
      exclude: ['assets', 'assets/**'],
    });
    const deployLogs = new logs.LogGroup(this, 'SiteDeployLogs', {
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: destroy ? RemovalPolicy.DESTROY : RemovalPolicy.RETAIN,
    });
    const deployRole = new iam.Role(this, 'SiteDeployRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: `Long Tweet ${stage}: uploads the web app to app/ only`,
    });
    deployRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'OwnLogs',
        actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
        resources: [deployLogs.logGroupArn, `${deployLogs.logGroupArn}:*`],
      }),
    );
    deployRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadSourceZips',
        actions: ['s3:GetObject'],
        resources: [
          assetsZip.bucket.arnForObjects(assetsZip.s3ObjectKey),
          shellZip.bucket.arnForObjects(shellZip.s3ObjectKey),
        ],
      }),
    );
    deployRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'WriteAppOnly',
        actions: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject'],
        resources: [this.bucket.arnForObjects(`${APP_PREFIX}*`)],
      }),
    );
    deployRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ListAppOnly',
        actions: ['s3:ListBucket'],
        resources: [this.bucket.bucketArn],
        conditions: { StringLike: { 's3:prefix': [APP_PREFIX, `${APP_PREFIX}*`] } },
      }),
    );
    deployRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'InvalidateThisDistribution',
        actions: ['cloudfront:CreateInvalidation', 'cloudfront:GetInvalidation'],
        resources: [this.distribution.distributionArn],
      }),
    );
    const fixedDeployRole = deployRole.withoutPolicyUpdates();

    const assets = new s3deploy.BucketDeployment(this, 'DeployAssets', {
      sources: [s3deploy.Source.bucket(assetsZip.bucket, assetsZip.s3ObjectKey)],
      destinationBucket: this.bucket,
      destinationKeyPrefix: `${APP_PREFIX}assets/`,
      prune: false,
      cacheControl: [s3deploy.CacheControl.fromString('public, max-age=31536000, immutable')],
      memoryLimit: 512,
      role: fixedDeployRole,
      logGroup: deployLogs,
    });
    const shell = new s3deploy.BucketDeployment(this, 'DeployShell', {
      sources: [s3deploy.Source.bucket(shellZip.bucket, shellZip.s3ObjectKey)],
      destinationBucket: this.bucket,
      destinationKeyPrefix: APP_PREFIX,
      exclude: ['assets/*'],
      prune: true,
      cacheControl: [s3deploy.CacheControl.fromString('public, max-age=0, must-revalidate')],
      distribution: this.distribution,
      distributionPaths: ['/*'],
      memoryLimit: 512,
      role: fixedDeployRole,
      logGroup: deployLogs,
    });
    shell.node.addDependency(assets);
    this.siteDeployRole = deployRole;

    // Belt and braces: the bucket itself also refuses the deployment role
    // anything outside app/.
    this.bucket.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'DenySiteDeployOutsideApp',
        effect: iam.Effect.DENY,
        principals: [new iam.ArnPrincipal(deployRole.roleArn)],
        actions: ['s3:PutObject', 's3:DeleteObject', 's3:DeleteObjectVersion'],
        notResources: [this.bucket.arnForObjects(`${APP_PREFIX}*`)],
      }),
    );

    // Uptime fixture ----------------------------------------------------------
    // A fixed post page at posts/healthchk, written at deploy time by a custom
    // resource whose role may put that one key and nothing else. Health
    // checks that load /healthchk exercise the same path as every post.
    //
    // The resource keeps one physical id whatever the page says. CloudFormation
    // treats a changed physical id as a replacement and then deletes the "old"
    // resource; with an id derived from the page, that delete would remove the
    // very key the update had just written. For the same reason there is no
    // delete call at all: nothing this resource does can take the page away.
    // A changed page still triggers an update, because the page is part of
    // the resource's properties.

    const fixtureHtml = renderHealthFixture(
      knownSiteUrl ?? 'https://longtweet.invalid',
      config.siteName,
    );
    const fixtureLogs = new logs.LogGroup(this, 'HealthFixtureLogs', {
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: destroy ? RemovalPolicy.DESTROY : RemovalPolicy.RETAIN,
    });
    const fixtureRole = new iam.Role(this, 'HealthFixtureRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: `Long Tweet ${stage}: writes the uptime fixture posts/healthchk only`,
    });
    fixtureRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'OwnLogs',
        actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
        resources: [fixtureLogs.logGroupArn, `${fixtureLogs.logGroupArn}:*`],
      }),
    );
    fixtureRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'FixtureOnly',
        actions: ['s3:PutObject'],
        resources: [this.bucket.arnForObjects(HEALTH_FIXTURE_KEY)],
      }),
    );
    this.healthFixtureRole = fixtureRole;
    const putFixture: cr.AwsSdkCall = {
      service: 'S3',
      action: 'putObject',
      parameters: {
        Bucket: this.bucket.bucketName,
        Key: HEALTH_FIXTURE_KEY,
        Body: fixtureHtml,
        ContentType: 'text/html; charset=utf-8',
        CacheControl: POST_CACHE_CONTROL,
      },
      physicalResourceId: cr.PhysicalResourceId.of(HEALTH_FIXTURE_RESOURCE_ID),
      logging: cr.Logging.withDataHidden(),
    };
    new cr.AwsCustomResource(this, 'HealthFixture', {
      onCreate: putFixture,
      onUpdate: putFixture,
      role: fixtureRole.withoutPolicyUpdates(),
      logGroup: fixtureLogs,
      installLatestAwsSdk: false,
    });

    // Optional DNS ----------------------------------------------------------

    if (config.domain?.hostedZone) {
      const zone = route53.HostedZone.fromHostedZoneAttributes(this, 'Zone', {
        hostedZoneId: config.domain.hostedZone.id,
        zoneName: config.domain.hostedZone.name,
      });
      const target = route53.RecordTarget.fromAlias(
        new targets.CloudFrontTarget(this.distribution),
      );
      new route53.ARecord(this, 'AliasA', { zone, recordName: config.domain.name, target });
      new route53.AaaaRecord(this, 'AliasAAAA', { zone, recordName: config.domain.name, target });
    }

    // Outputs ---------------------------------------------------------------

    new CfnOutput(this, 'SiteUrl', { value: this.siteUrl, description: 'Open this in a browser' });
    new CfnOutput(this, 'OwnerMigrationClusterArn', {
      value: this.ownerDb.migrationConnection.OWNER_CLUSTER_ARN,
    });
    new CfnOutput(this, 'OwnerMigrationSecretArn', {
      value: this.ownerDb.migrationConnection.OWNER_SECRET_ARN,
    });
    new CfnOutput(this, 'OwnerIngestQueueUrl', { value: this.ownerDb.queue.queueUrl });
    new CfnOutput(this, 'AdminEnrollmentSecretArn', { value: adminEnrollment.secretArn });
    new CfnOutput(this, 'DistributionId', { value: this.distribution.distributionId });
    new CfnOutput(this, 'DistributionDomainName', {
      value: this.distribution.distributionDomainName,
    });
    new CfnOutput(this, 'BucketName', { value: this.bucket.bucketName });
    new CfnOutput(this, 'TableArn', { value: this.table.tableArn });
    new CfnOutput(this, 'TableName', { value: this.table.tableName });
    new CfnOutput(this, 'FunctionName', { value: this.fn.functionName });
    new CfnOutput(this, 'ApiId', { value: this.api.apiId });

    props.monitoring?.(this);
  }
}

function priceClassKey(value: StageConfig['priceClass']): keyof typeof cloudfront.PriceClass {
  switch (value) {
    case 'PriceClass_100':
      return 'PRICE_CLASS_100';
    case 'PriceClass_200':
      return 'PRICE_CLASS_200';
    case 'PriceClass_All':
      return 'PRICE_CLASS_ALL';
  }
}

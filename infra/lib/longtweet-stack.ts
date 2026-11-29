import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Aws, CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as apigw from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as targets from 'aws-cdk-lib/aws-route53-targets';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';
import { PRODUCTION_STAGE, type StageConfig } from '../config';
import { LEGACY_PREFIX } from '../../src/shared/routing';
import { viewerRequestCode, viewerResponseCode } from './edge-functions';
import {
  APP_PREFIX,
  CONTENT_PREFIX,
  POSTS_PREFIX,
  RESPONSE_SECURITY_HEADERS,
  ssmPrefix,
} from '../../src/shared/constants';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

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

  constructor(scope: Construct, id: string, props: LongTweetStackProps) {
    super(scope, id, props);
    const { config } = props;
    this.config = config;
    const stage = config.stage;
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
      ],
    });

    this.table = new dynamodb.Table(this, 'Table', {
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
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

    this.fn = new NodejsFunction(this, 'ApiFunction', {
      entry: `${REPO_ROOT}src/server/lambda.ts`,
      handler: 'handler',
      projectRoot: REPO_ROOT,
      depsLockFilePath: `${REPO_ROOT}package-lock.json`,
      runtime: lambda.Runtime.NODEJS_24_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 1024,
      timeout: Duration.seconds(15),
      logGroup: this.logGroup,
      description: `Long Tweet API (${stage})`,
      environment: {
        STAGE: stage,
        TABLE_NAME: this.table.tableName,
        BUCKET_NAME: this.bucket.bucketName,
        SSM_PREFIX: prefix,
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

    // Least privilege: only this table, only posts/ and content/ objects,
    // only this stage's parameters.
    this.fn.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'Table',
        actions: [
          'dynamodb:GetItem',
          'dynamodb:PutItem',
          'dynamodb:UpdateItem',
          'dynamodb:DeleteItem',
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
    this.fn.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'StageParameters',
        actions: ['ssm:GetParameters'],
        resources: [
          `arn:${Aws.PARTITION}:ssm:${Aws.REGION}:${Aws.ACCOUNT_ID}:parameter${prefix}/*`,
        ],
      }),
    );

    this.api = new apigw.HttpApi(this, 'HttpApi', {
      apiName: `longtweet-${stage}`,
      description: `Long Tweet API (${stage}), reached through CloudFront /api/*`,
      defaultIntegration: new HttpLambdaIntegration('Lambda', this.fn, {
        payloadFormatVersion: apigw.PayloadFormatVersion.VERSION_2_0,
      }),
      createDefaultStage: true,
    });
    const defaultStage = this.api.defaultStage?.node.defaultChild as apigw.CfnStage | undefined;
    defaultStage?.addPropertyOverride('DefaultRouteSettings', {
      ThrottlingRateLimit: config.apiThrottle.rateLimit,
      ThrottlingBurstLimit: config.apiThrottle.burstLimit,
    });

    // CDN -------------------------------------------------------------------

    const routerFunction = new cloudfront.Function(this, 'RouterFunction', {
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      comment: 'Routes SPA paths, assets and post ids to S3 keys',
      code: cloudfront.FunctionCode.fromInline(viewerRequestCode()),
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
      { protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY },
    );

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
        functionAssociations: [
          { eventType: cloudfront.FunctionEventType.VIEWER_REQUEST, function: routerFunction },
          {
            eventType: cloudfront.FunctionEventType.VIEWER_RESPONSE,
            function: postHeadersFunction,
          },
        ],
      },
      additionalBehaviors: {
        '/api/*': {
          origin: apiOrigin,
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
          allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
          cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
          originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
          responseHeadersPolicy: securityHeaders,
          compress: true,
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
          ttl: Duration.seconds(10),
        },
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

    // CloudFront may read the SPA and the post pages, never post bodies.
    this.bucket.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'DenyCloudFrontContent',
        effect: iam.Effect.DENY,
        principals: [new iam.ServicePrincipal('cloudfront.amazonaws.com')],
        actions: ['s3:GetObject'],
        resources: [this.bucket.arnForObjects(`${CONTENT_PREFIX}*`)],
      }),
    );

    // Invalidate /{id} on delete, like the 2020 code. This policy is separate
    // from the function's default policy so the function does not depend on
    // the distribution (which depends on the API, which depends on the function).
    const fnRole = this.fn.role;
    if (!fnRole) throw new Error('The API function has no role');
    new iam.Policy(this, 'InvalidatePolicy', {
      roles: [fnRole],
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
    // Both deployments write only under app/, and prune only there. A site
    // deploy can never touch posts/ or content/; the bucket policy below
    // enforces that for the deployment role as well.

    const assets = new s3deploy.BucketDeployment(this, 'DeployAssets', {
      sources: [s3deploy.Source.asset(`${webAssetsDir}/assets`)],
      destinationBucket: this.bucket,
      destinationKeyPrefix: `${APP_PREFIX}assets/`,
      prune: true,
      cacheControl: [s3deploy.CacheControl.fromString('public, max-age=31536000, immutable')],
      memoryLimit: 512,
    });
    const shell = new s3deploy.BucketDeployment(this, 'DeployShell', {
      sources: [s3deploy.Source.asset(webAssetsDir, { exclude: ['assets', 'assets/**'] })],
      destinationBucket: this.bucket,
      destinationKeyPrefix: APP_PREFIX,
      exclude: ['assets/*'],
      prune: true,
      cacheControl: [s3deploy.CacheControl.fromString('public, max-age=0, must-revalidate')],
      distribution: this.distribution,
      distributionPaths: ['/*'],
      memoryLimit: 512,
    });
    shell.node.addDependency(assets);

    const deployRoles = [...new Set([assets.handlerRole, shell.handlerRole])];
    deployRoles.forEach((role, index) => {
      this.bucket.addToResourcePolicy(
        new iam.PolicyStatement({
          sid: `DenySiteDeployOnPosts${index}`,
          effect: iam.Effect.DENY,
          principals: [new iam.ArnPrincipal(role.roleArn)],
          actions: ['s3:PutObject', 's3:DeleteObject', 's3:DeleteObjectVersion'],
          resources: [
            this.bucket.arnForObjects(`${POSTS_PREFIX}*`),
            this.bucket.arnForObjects(`${CONTENT_PREFIX}*`),
            this.bucket.arnForObjects(`${LEGACY_PREFIX}*`),
          ],
        }),
      );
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
    new CfnOutput(this, 'DistributionId', { value: this.distribution.distributionId });
    new CfnOutput(this, 'DistributionDomainName', {
      value: this.distribution.distributionDomainName,
    });
    new CfnOutput(this, 'BucketName', { value: this.bucket.bucketName });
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

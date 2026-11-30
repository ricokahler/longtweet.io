import { CloudFrontClient } from '@aws-sdk/client-cloudfront';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { GetParametersCommand, SSMClient } from '@aws-sdk/client-ssm';
import { handle, type LambdaContext, type LambdaEvent } from '@hono/aws-lambda';
import type { AdminMetrics } from './admin/metrics';
import { DynamoKeyValueStore } from './adapters/dynamodb';
import { S3BlobStore } from './adapters/s3';
import { createApp, type RequestInfo, type RequestLike } from './app';
import { deriveSealingKey } from './auth/sealed';
import type { XConsumer } from './auth/x';
import { CloudFrontInvalidator, noopInvalidator } from './cdn';
import { baseConfigFromEnv, normalizeSiteUrl, type AppConfig } from './config';
import { S3ExportStore } from './exports';
import { HEALTH_FIXTURE_KEY } from '../shared/routing';
import { createJsonLogger } from './logger';
import { DynamoRateLimiter } from './rate-limit';
import { runDeletionSweep } from './sweeper';

// AWS Lambda entry: the Hono app behind API Gateway (HTTP API, payload v2),
// reached only through CloudFront's /api/* behavior.

interface RuntimeParameter {
  siteUrl?: string;
  distributionId?: string;
}

export interface StageParameters {
  runtime: RuntimeParameter;
  x: XConsumer | null;
}

/** Reads this stage's parameters from SSM Parameter Store, once per cold start. */
export async function loadStageParameters(
  ssm: SSMClient,
  prefix: string,
): Promise<StageParameters> {
  const names = {
    runtime: `${prefix}/runtime`,
    xKey: `${prefix}/x-consumer-key`,
    xSecret: `${prefix}/x-consumer-secret`,
  };
  const result = await ssm.send(
    new GetParametersCommand({ Names: Object.values(names), WithDecryption: true }),
  );
  const value = (name: string) => result.Parameters?.find((p) => p.Name === name)?.Value;
  let runtime: RuntimeParameter = {};
  const runtimeJson = value(names.runtime);
  if (runtimeJson) runtime = JSON.parse(runtimeJson) as RuntimeParameter;
  const consumerKey = value(names.xKey);
  const consumerSecret = value(names.xSecret);
  return {
    runtime,
    x: consumerKey && consumerSecret ? { consumerKey, consumerSecret } : null,
  };
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing environment variable ${name}`);
  return value;
}

type LambdaBindings = { event: LambdaEvent; lambdaContext: LambdaContext };

/** Reads a secret string from Secrets Manager, once per cold start. */
export async function loadOriginSecret(
  client: SecretsManagerClient,
  secretId: string,
): Promise<string> {
  const result = await client.send(new GetSecretValueCommand({ SecretId: secretId }));
  if (!result.SecretString) throw new Error('The origin secret is empty');
  return result.SecretString;
}

/**
 * The client IP comes only from CloudFront-Viewer-Address ("ip:port"), which
 * CloudFront sets itself. Requests reach this code only with the origin
 * secret, so the header cannot be forged by calling API Gateway directly.
 * Without it, every request shares one "unknown" rate-limit bucket.
 */
export function lambdaRequestInfo(c: RequestLike): RequestInfo {
  const env = c.env as Partial<LambdaBindings> | undefined;
  const viewer = c.req.header('cloudfront-viewer-address') ?? '';
  const separator = viewer.lastIndexOf(':');
  const ip = separator > 0 ? viewer.slice(0, separator) : 'unknown';
  return { requestId: env?.lambdaContext?.awsRequestId, ip };
}

/** Deep health: the uptime fixture page is in the bucket (HeadObject needs s3:GetObject on it). */
export function fixtureCheck(s3: S3Client, bucket: string): () => Promise<boolean> {
  return async () => {
    try {
      await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: HEALTH_FIXTURE_KEY }));
      return true;
    } catch {
      return false;
    }
  };
}

async function buildHandler() {
  const region = process.env.AWS_REGION;
  const tableName = required('TABLE_NAME');
  const bucket = required('BUCKET_NAME');
  const stage = required('STAGE');
  const dynamo = new DynamoDBClient({ region });
  const s3 = new S3Client({ region });
  const secrets = new SecretsManagerClient({ region });
  const [params, originSecret, stateSecret] = await Promise.all([
    loadStageParameters(new SSMClient({ region }), required('SSM_PREFIX')),
    loadOriginSecret(secrets, required('ORIGIN_SECRET_ARN')),
    loadOriginSecret(secrets, required('STATE_SECRET_ARN')),
  ]);
  const base = baseConfigFromEnv(process.env);
  const config: AppConfig = {
    ...base,
    siteUrl: base.siteUrl ?? normalizeSiteUrl(params.runtime.siteUrl),
    x: params.x,
  };
  const cdn = params.runtime.distributionId
    ? new CloudFrontInvalidator({
        client: new CloudFrontClient({ region: 'us-east-1' }),
        distributionId: params.runtime.distributionId,
      })
    : noopInvalidator;
  const kv = new DynamoKeyValueStore({ client: dynamo, tableName });
  const blobs = new S3BlobStore({ client: s3, bucket });
  const logger = createJsonLogger({ stage });
  const enrollmentSecret = process.env.ADMIN_ENROLLMENT_SECRET_ARN;
  let metrics: Promise<AdminMetrics> | undefined;
  const app = createApp({
    kv,
    blobs,
    exports: new S3ExportStore({ client: s3, bucket }),
    checkFixture: fixtureCheck(s3, bucket),
    originSecret,
    stateKey: deriveSealingKey(stateSecret, 'x-login-state'),
    rateLimiter: new DynamoRateLimiter({ client: dynamo, tableName }),
    cdn,
    config,
    ...(config.siteUrl && enrollmentSecret
      ? {
          admin: {
            origin: config.siteUrl,
            enrollmentToken: () => loadOriginSecret(secrets, enrollmentSecret),
            metrics: () =>
              (metrics ??= import('./admin/metrics').then(({ createAdminMetrics }) =>
                createAdminMetrics({
                  stage,
                  distributionId: params.runtime.distributionId,
                  billingViewArn: process.env.ADMIN_BILLING_VIEW_ARN,
                }),
              )),
          },
        }
      : {}),
    logger,
    requestInfo: lambdaRequestInfo,
  });
  // Throws when any deletion job failed, so the invocation counts as an error.
  const sweep = () => runDeletionSweep({ kv, blobs, cdn }, logger, stage);
  return { http: handle(app), sweep };
}

/** EventBridge's scheduled events run the deletion sweeper instead of the API. */
export function isScheduledEvent(event: unknown): boolean {
  const e = event as { source?: unknown; 'detail-type'?: unknown } | null;
  return e?.source === 'aws.events' && e['detail-type'] === 'Scheduled Event';
}

let handlerPromise: ReturnType<typeof buildHandler> | undefined;

export const handler = async (event: LambdaEvent, context: LambdaContext) => {
  handlerPromise ??= buildHandler().catch((error: unknown) => {
    // Let the next invocation retry the cold start (for example after a throttled SSM call).
    handlerPromise = undefined;
    throw error;
  });
  const built = await handlerPromise;
  if (isScheduledEvent(event)) return built.sweep();
  return built.http(event, context);
};

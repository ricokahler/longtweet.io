import { CloudFrontClient } from '@aws-sdk/client-cloudfront';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { S3Client } from '@aws-sdk/client-s3';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { GetParametersCommand, SSMClient } from '@aws-sdk/client-ssm';
import { handle, type LambdaContext, type LambdaEvent } from '@hono/aws-lambda';
import { DynamoKeyValueStore } from './adapters/dynamodb';
import { S3BlobStore } from './adapters/s3';
import { createApp, type RequestInfo, type RequestLike } from './app';
import type { XConsumer } from './auth/x';
import { CloudFrontInvalidator, noopInvalidator } from './cdn';
import { baseConfigFromEnv, normalizeSiteUrl, type AppConfig } from './config';
import { S3ExportStore } from './exports';
import { createJsonLogger } from './logger';
import { DynamoRateLimiter } from './rate-limit';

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

/** Reads the CloudFront origin secret from Secrets Manager, once per cold start. */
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

async function buildHandler() {
  const region = process.env.AWS_REGION;
  const tableName = required('TABLE_NAME');
  const bucket = required('BUCKET_NAME');
  const stage = required('STAGE');
  const dynamo = new DynamoDBClient({ region });
  const s3 = new S3Client({ region });
  const [params, originSecret] = await Promise.all([
    loadStageParameters(new SSMClient({ region }), required('SSM_PREFIX')),
    loadOriginSecret(new SecretsManagerClient({ region }), required('ORIGIN_SECRET_ARN')),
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
  const app = createApp({
    kv: new DynamoKeyValueStore({ client: dynamo, tableName }),
    blobs: new S3BlobStore({ client: s3, bucket }),
    exports: new S3ExportStore({ client: s3, bucket }),
    originSecret,
    rateLimiter: new DynamoRateLimiter({ client: dynamo, tableName }),
    cdn,
    config,
    logger: createJsonLogger({ stage }),
    requestInfo: lambdaRequestInfo,
  });
  return handle(app);
}

let handlerPromise: ReturnType<typeof buildHandler> | undefined;

export const handler = async (event: LambdaEvent, context: LambdaContext) => {
  handlerPromise ??= buildHandler().catch((error: unknown) => {
    // Let the next invocation retry the cold start (for example after a throttled SSM call).
    handlerPromise = undefined;
    throw error;
  });
  const appHandler = await handlerPromise;
  return appHandler(event, context);
};

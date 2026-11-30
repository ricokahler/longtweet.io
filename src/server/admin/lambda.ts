import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { handle, type LambdaContext, type LambdaEvent } from '@hono/aws-lambda';
import { normalizeSiteUrl } from '../config';
import { DynamoRateLimiter } from '../rate-limit';
import { readPostgresContent } from '../owner-db/content';
import { ownerDataApi, parameter } from '../owner-db/data';
import { readMigrationRuns } from '../owner-db/migration-runs';
import { PostgresOwnerStore } from '../owner-db/owner-store';
import { createAdminMetrics } from './metrics';
import { createAdminApp } from './routes';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing environment variable ${name}`);
  return value;
}

export async function adminRuntime(client: SSMClient, name: string) {
  const result = await client.send(new GetParameterCommand({ Name: name }));
  const value = result.Parameter?.Value;
  if (!value) throw new Error('Missing owner runtime config');
  return JSON.parse(value) as { siteUrl?: string; distributionId?: string };
}

export async function adminSecret(client: SecretsManagerClient, id: string) {
  const secret = (await client.send(new GetSecretValueCommand({ SecretId: id }))).SecretString;
  if (!secret) throw new Error('Missing owner secret');
  return secret;
}

async function buildHandler() {
  const secrets = new SecretsManagerClient({});
  const [runtime, originSecret] = await Promise.all([
    adminRuntime(new SSMClient({}), required('RUNTIME_PARAMETER')),
    adminSecret(secrets, required('ORIGIN_SECRET_ARN')),
  ]);
  const origin = normalizeSiteUrl(runtime.siteUrl);
  if (!origin) throw new Error('Missing owner site URL');
  const db = ownerDataApi();
  const enrollmentSecret = required('ADMIN_ENROLLMENT_SECRET_ARN');
  const metrics = createAdminMetrics({
    stage: required('STAGE'),
    distributionId: runtime.distributionId,
    billingViewArn: process.env.ADMIN_BILLING_VIEW_ARN,
  });
  const app = createAdminApp({
    kv: new PostgresOwnerStore(db),
    now: Date.now,
    originSecret,
    config: {
      origin,
      enrollmentToken: () => adminSecret(secrets, enrollmentSecret),
      readContent: (now) => readPostgresContent(db, now),
      readMigrationRuns: () => readMigrationRuns(db),
      metrics: () => Promise.resolve(metrics),
    },
    rateLimiter: new DynamoRateLimiter({
      client: new DynamoDBClient({}),
      tableName: required('TABLE_NAME'),
    }),
    ip: (c) => {
      const viewer = c.req.header('cloudfront-viewer-address') ?? '';
      const separator = viewer.lastIndexOf(':');
      return separator > 0 ? viewer.slice(0, separator) : 'unknown';
    },
  });
  return handle(app);
}

let ready: ReturnType<typeof buildHandler> | undefined;
export async function handler(
  event: LambdaEvent | { ownerMaintenance: true },
  context: LambdaContext,
) {
  if ('ownerMaintenance' in event) {
    await ownerDataApi().execute('DELETE FROM owner_state WHERE expires_at <= :now_ms', [
      parameter('now_ms', Date.now()),
    ]);
    return;
  }
  ready ??= buildHandler().catch((error: unknown) => {
    ready = undefined;
    throw error;
  });
  return (await ready)(event, context);
}

import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  BeginTransactionCommand,
  CommitTransactionCommand,
  RollbackTransactionCommand,
} from '@aws-sdk/client-rds-data';
import type { CloudFormationCustomResourceEvent } from 'aws-lambda';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { databaseResuming, ownerDataApi, parameter, type DataApi } from './data';

export interface Migration {
  id: string;
  sql: string;
}

export async function readMigrations(dir: string): Promise<Migration[]> {
  return Promise.all(
    (await readdir(dir))
      .filter((name) => /^\d{3}_[a-z_]+\.sql$/.test(name))
      .sort()
      .map(async (name) => ({ id: name, sql: await readFile(path.join(dir, name), 'utf8') })),
  );
}

export function migrationStatements(sql: string) {
  return sql
    .split(/^-- statement\s*$/m)
    .map((statement) => statement.trim())
    .filter(Boolean);
}

async function begin(db: DataApi) {
  const deadline = Date.now() + 55_000;
  for (;;) {
    try {
      return await db.client.send(new BeginTransactionCommand(db.connection), {
        abortSignal: AbortSignal.timeout(10_000),
      });
    } catch (error) {
      if (
        !(error instanceof Error) ||
        (!databaseResuming(error) &&
          !['DatabaseUnavailableException', 'AbortError'].includes(error.name)) ||
        Date.now() >= deadline
      )
        throw error;
      await delay(2_000);
    }
  }
}

export async function migrate(
  db: DataApi,
  files: Migration[],
  credentials?: { admin: string; ingest: string; migration?: string },
) {
  const { resourceArn, secretArn } = db.connection;
  const started = await begin(db);
  const { transactionId } = started;
  if (!transactionId) throw new Error('The database did not start a migration transaction');
  const tx = { transactionId };
  try {
    await db.execute('SELECT 1 FROM pg_advisory_xact_lock(1, 3)', [], tx);
    await db.execute(
      `CREATE TABLE IF NOT EXISTS schema_migrations (
      migration text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now()
    )`,
      [],
      tx,
    );
    for (const { id, sql } of files) {
      const hash = createHash('sha256').update(sql).digest('hex');
      const idParam = parameter('id', id);
      const previous = await db.execute(
        'SELECT checksum FROM schema_migrations WHERE migration = :id',
        [idParam],
        tx,
      );
      const checksum = previous.records?.[0]?.[0]?.stringValue;
      if (checksum !== undefined) {
        if (checksum !== hash) throw new Error(`Applied SQL migration changed: ${id}`);
        continue;
      }
      for (const statement of migrationStatements(sql)) await db.execute(statement, [], tx);
      await db.execute(
        'INSERT INTO schema_migrations (migration, checksum) VALUES (:id, :hash)',
        [idParam, parameter('hash', hash)],
        tx,
      );
    }
    if (credentials) {
      await db.execute(
        'SELECT configure_owner_roles(:admin_password, :ingest_password)',
        [
          parameter('admin_password', credentials.admin),
          parameter('ingest_password', credentials.ingest),
        ],
        tx,
      );
    }
    if (credentials?.migration) {
      await db.execute(
        'SELECT configure_migration_role(:password)',
        [parameter('password', credentials.migration)],
        tx,
      );
    }
    await db.client.send(new CommitTransactionCommand({ resourceArn, secretArn, transactionId }), {
      abortSignal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    await db.client
      .send(new RollbackTransactionCommand({ resourceArn, secretArn, transactionId }), {
        abortSignal: AbortSignal.timeout(5_000),
      })
      .catch(() => undefined);
    throw error;
  }
}

export async function readOwnerPassword(
  client: SecretsManagerClient,
  arn: string,
  username: string,
) {
  const result = await client.send(new GetSecretValueCommand({ SecretId: arn }));
  let secret: { username?: string; password?: string } | null;
  try {
    secret = JSON.parse(result.SecretString ?? '{}') as {
      username?: string;
      password?: string;
    } | null;
  } catch {
    throw new Error('Missing owner database credentials');
  }
  if (secret?.username !== username || typeof secret.password !== 'string' || !secret.password)
    throw new Error('Missing owner database credentials');
  return secret.password;
}

export async function handler(event: CloudFormationCustomResourceEvent) {
  const physicalId =
    event.RequestType === 'Create' ? `${event.StackId}/owner-schema` : event.PhysicalResourceId;
  if (event.RequestType !== 'Delete') {
    const files = await readMigrations('/var/task/migrations');
    if (!files.length) throw new Error('No owner SQL migrations bundled');
    const { ADMIN_DB_SECRET_ARN, INGEST_DB_SECRET_ARN, MIGRATION_DB_SECRET_ARN } = process.env;
    if (!ADMIN_DB_SECRET_ARN || !INGEST_DB_SECRET_ARN || !MIGRATION_DB_SECRET_ARN)
      throw new Error('Missing owner database roles');
    const secrets = new SecretsManagerClient({});
    const [admin, ingest, migration] = await Promise.all([
      readOwnerPassword(secrets, ADMIN_DB_SECRET_ARN, 'longtweet_admin'),
      readOwnerPassword(secrets, INGEST_DB_SECRET_ARN, 'longtweet_ingest'),
      readOwnerPassword(secrets, MIGRATION_DB_SECRET_ARN, 'longtweet_migration'),
    ]);
    await migrate(ownerDataApi(process.env, 35_000), files, { admin, ingest, migration });
  }
  return { PhysicalResourceId: physicalId };
}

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

async function wake(db: DataApi) {
  for (let attempt = 0; ; attempt++) {
    try {
      await db.execute(`CREATE TABLE IF NOT EXISTS schema_migrations (
        migration text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now()
      )`);
      return;
    } catch (error) {
      if (
        (!databaseResuming(error) &&
          (!(error instanceof Error) || error.name !== 'DatabaseUnavailableException')) ||
        attempt >= 29
      )
        throw error;
      await delay(2_000);
    }
  }
}

export async function migrate(db: DataApi, files: Migration[]) {
  await wake(db);
  const { resourceArn, secretArn } = db.connection;
  const started = await db.client.send(new BeginTransactionCommand(db.connection));
  const { transactionId } = started;
  if (!transactionId) throw new Error('The database did not start a migration transaction');
  const tx = { transactionId };
  try {
    await db.execute('SELECT 1 FROM pg_advisory_xact_lock(1, 3)', [], tx);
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
    await db.client.send(new CommitTransactionCommand({ resourceArn, secretArn, transactionId }));
  } catch (error) {
    await db.client
      .send(new RollbackTransactionCommand({ resourceArn, secretArn, transactionId }))
      .catch(() => undefined);
    throw error;
  }
}

export async function handler(event: CloudFormationCustomResourceEvent) {
  const physicalId =
    event.RequestType === 'Create' ? `${event.StackId}/owner-schema` : event.PhysicalResourceId;
  if (event.RequestType !== 'Delete') {
    const files = await readMigrations('/var/task/migrations');
    if (!files.length) throw new Error('No owner SQL migrations bundled');
    await migrate(ownerDataApi(), files);
  }
  return { PhysicalResourceId: physicalId };
}

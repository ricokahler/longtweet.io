import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { ExecuteStatementCommand, RDSDataClient } from '@aws-sdk/client-rds-data';
import { mockClient } from 'aws-sdk-client-mock';
import { afterAll } from 'vitest';
import { DataApi, OWNER_DATABASE } from '../../../src/server/owner-db/data';
import { migrationStatements, readMigrations } from '../../../src/server/owner-db/migrate';
import { MigrationLedger } from '../load/ledger';

const connections: PGlite[] = [];
afterAll(async () => {
  await Promise.all(connections.map((db) => db.close()));
});

export async function ledgerDb(clock?: () => number) {
  const pg = new PGlite();
  connections.push(pg);
  const dir = fileURLToPath(new URL('../../../src/server/owner-db/migrations', import.meta.url));
  for (const file of await readMigrations(dir)) {
    for (const sql of migrationStatements(file.sql)) await pg.exec(sql);
  }
  let fault: (
    sql: string,
    values: Map<string | undefined, string | number | null>,
    client: RDSDataClient,
  ) => boolean | Promise<boolean> = () => false;
  let lostResponse: typeof fault = () => false;
  async function execute(input: ExecuteStatementCommand['input'], client: RDSDataClient) {
    const values = new Map(
      input.parameters?.map(({ name, value }) => [
        name,
        value?.stringValue ?? value?.longValue ?? null,
      ]),
    );
    if (!input.sql || (await fault(input.sql, values, client)))
      throw new Error('Test database unavailable');
    if (clock && input.sql === 'SELECT to_json(now())::text') {
      return { records: [[{ stringValue: JSON.stringify(new Date(clock()).toISOString()) }]] };
    }
    const names: string[] = [];
    const statement = clock
      ? input.sql.replaceAll(
          'clock_timestamp()',
          `CAST('${new Date(clock()).toISOString()}' AS timestamptz)`,
        )
      : input.sql;
    const sql = statement.replace(/(?<!:):([a-z_][a-z_0-9]*)/g, (match, name: string) => {
      if (!values.has(name)) return match;
      if (!names.includes(name)) names.push(name);
      return `$${names.indexOf(name) + 1}`;
    });
    const result = await pg.query<Record<string, unknown>>(
      sql,
      names.map((name) => values.get(name)),
    );
    if (await lostResponse(input.sql, values, client)) throw new Error('Data API response lost');
    return {
      numberOfRecordsUpdated: result.affectedRows ?? 0,
      records: result.rows.map((row) =>
        Object.values(row).map((value) =>
          value === null
            ? { isNull: true }
            : { stringValue: typeof value === 'string' ? value : JSON.stringify(value) },
        ),
      ),
    };
  }
  function openDb() {
    const client = new RDSDataClient({ region: 'us-east-1' });
    mockClient(client)
      .on(ExecuteStatementCommand)
      .callsFake((input: ExecuteStatementCommand['input']) => execute(input, client));
    return new DataApi(client, {
      resourceArn: 'example-cluster',
      secretArn: 'example-secret',
      database: OWNER_DATABASE,
    });
  }
  const db = openDb();
  return {
    pg,
    db,
    ledger: () => new MigrationLedger(db, openDb),
    failQueries: (fn: typeof fault) => {
      fault = fn;
    },
    loseResponses: (fn: typeof lostResponse) => {
      lostResponse = fn;
    },
  };
}

export const backupFlags = [
  '--dynamodb-backup',
  'test-backup',
  '--aurora-snapshot',
  'test-snapshot',
];

export async function testLedgerDeps() {
  const { ledger } = await ledgerDb();
  return { ledger, verifyBackups: () => Promise.resolve() };
}

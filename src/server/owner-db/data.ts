import { AsyncLocalStorage } from 'node:async_hooks';
import {
  ExecuteStatementCommand,
  RDSDataClient,
  type ExecuteStatementCommandInput,
  type SqlParameter,
} from '@aws-sdk/client-rds-data';

export const OWNER_DATABASE = 'longtweet_owner';
export const DB_QUERY_TIMEOUT_MS = 12_000;
export const dbRequestDeadline = new AsyncLocalStorage<AbortSignal>();

interface Connection {
  resourceArn: string;
  secretArn: string;
  database: string;
}

export class DataApi {
  constructor(
    readonly client: RDSDataClient,
    readonly connection: Connection,
    private readonly timeoutMs = DB_QUERY_TIMEOUT_MS,
  ) {}

  async execute(
    sql: string,
    parameters: SqlParameter[] = [],
    options: Pick<ExecuteStatementCommandInput, 'transactionId'> = {},
  ) {
    const abortSignal = dbRequestDeadline.getStore() ?? AbortSignal.timeout(this.timeoutMs);
    if (abortSignal.aborted) throw new DatabaseDeadlineError();
    try {
      return await this.client.send(
        new ExecuteStatementCommand({ ...this.connection, sql, parameters, ...options }),
        { abortSignal },
      );
    } catch (error) {
      if (abortSignal.aborted) throw new DatabaseDeadlineError();
      throw error;
    }
  }

  async json<T>(sql: string, parameters: SqlParameter[] = []): Promise<T> {
    const result = await this.execute(sql, parameters);
    const value = result.records?.[0]?.[0]?.stringValue;
    if (value === undefined) throw new Error('The owner database did not return JSON');
    return JSON.parse(value) as T;
  }
}

export function parameter(name: string, value: string | number): SqlParameter {
  return {
    name,
    value: typeof value === 'number' ? { longValue: value } : { stringValue: value },
  };
}

export function ownerDataApi(env = process.env, timeoutMs = DB_QUERY_TIMEOUT_MS) {
  const { OWNER_CLUSTER_ARN: resourceArn, OWNER_SECRET_ARN: secretArn } = env;
  if (!resourceArn || !secretArn) throw new Error('Missing owner database configuration');
  return new DataApi(
    new RDSDataClient({ maxAttempts: 1 }),
    { resourceArn, secretArn, database: OWNER_DATABASE },
    timeoutMs,
  );
}

export class DatabaseDeadlineError extends Error {}

export function databaseResuming(error: unknown) {
  return (
    error instanceof DatabaseDeadlineError ||
    (error instanceof Error && error.name === 'DatabaseResumingException')
  );
}

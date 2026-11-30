import {
  ExecuteStatementCommand,
  RDSDataClient,
  type ExecuteStatementCommandInput,
  type SqlParameter,
} from '@aws-sdk/client-rds-data';

export const OWNER_DATABASE = 'longtweet_owner';

interface Connection {
  resourceArn: string;
  secretArn: string;
  database: string;
}

export class DataApi {
  constructor(
    readonly client: RDSDataClient,
    readonly connection: Connection,
  ) {}

  execute(
    sql: string,
    parameters: SqlParameter[] = [],
    options: Pick<ExecuteStatementCommandInput, 'transactionId'> = {},
  ) {
    return this.client.send(
      new ExecuteStatementCommand({ ...this.connection, sql, parameters, ...options }),
    );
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

export function ownerDataApi(env = process.env) {
  const { OWNER_CLUSTER_ARN: resourceArn, OWNER_SECRET_ARN: secretArn } = env;
  if (!resourceArn || !secretArn) throw new Error('Missing owner database configuration');
  return new DataApi(new RDSDataClient({ maxAttempts: 1 }), {
    resourceArn,
    secretArn,
    database: OWNER_DATABASE,
  });
}

export function databaseResuming(error: unknown) {
  return error instanceof Error && error.name === 'DatabaseResumingException';
}

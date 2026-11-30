import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { SQSClient } from '@aws-sdk/client-sqs';
import { DynamoKeyValueStore } from '../src/server/adapters/dynamodb';
import { backfillContentEvents } from '../src/server/admin/backfill';
import { enqueueContent } from '../src/server/owner-db/queue';
import { args, fail, runCli } from './migration/cli/shared';
import { assertPlainTableName } from './migration/load/target';

const usage =
  'Usage: npm run backfill:analytics -- --table <new-stack-table> --queue <owner-ingest-queue-url> [--region <region>]';

process.exitCode = await runCli(async () => {
  const {
    table,
    queue,
    region = 'us-east-1',
  } = args(
    {
      table: { type: 'string' },
      queue: { type: 'string' },
      region: { type: 'string' },
    },
    usage,
  );
  if (!table || !queue) fail(usage, 64);
  assertPlainTableName(table);
  const dynamo = new DynamoDBClient({ region });
  const sqs = new SQSClient({ region });
  try {
    await backfillContentEvents(
      new DynamoKeyValueStore({ client: dynamo, tableName: table }),
      enqueueContent(sqs, queue),
    );
  } finally {
    dynamo.destroy();
    sqs.destroy();
  }
  console.log('Existing content events queued.');
  return 0;
});

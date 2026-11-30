import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoKeyValueStore } from '../src/server/adapters/dynamodb';
import { createFsStorage } from '../src/server/adapters/fs';
import { backfillContentStats } from '../src/server/admin/backfill';
import { claimServerPid } from '../src/server/server-pid';
import { args, fail, runCli, userPath } from './migration/cli/shared';
import { assertPlainTableName } from './migration/load/target';

const usage =
  'Usage: npm run backfill:analytics -- --data-dir <dir> | --table <new-stack-table> [--region <region>]';

process.exitCode = await runCli(async () => {
  const options = args(
    {
      'data-dir': { type: 'string' },
      table: { type: 'string' },
      region: { type: 'string' },
    },
    usage,
  );
  const dir = options['data-dir'];
  const table = options.table;
  if (Boolean(dir) === Boolean(table) || (dir && options.region)) fail(usage, 64);

  if (table) {
    assertPlainTableName(table);
    const client = new DynamoDBClient({ region: options.region ?? 'us-east-1' });
    try {
      await backfillContentStats(new DynamoKeyValueStore({ client, tableName: table }));
    } finally {
      client.destroy();
    }
  } else if (dir) {
    const path = userPath(dir);
    const release = await claimServerPid(path, 0);
    try {
      await backfillContentStats(createFsStorage(path).kv);
    } finally {
      release();
    }
  }
  console.log('Analytics backfill complete.');
  return 0;
});

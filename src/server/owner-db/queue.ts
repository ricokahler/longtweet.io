import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { SendMessageBatchCommand, SQSClient } from '@aws-sdk/client-sqs';
import { DynamoKeyValueStore } from '../adapters/dynamodb';
import type { KeyValueStore } from '../adapters/types';
import { sha256Hex } from '../ids';
import { createJsonLogger } from '../logger';
import { streamEvents, type ContentEvent, type RelayStreamRecord } from './events';

const BATCH_SIZE = 10;
const FALLBACK_PREFIX = 'owner-relay/';
const FALLBACK_TTL_MS = 14 * 24 * 60 * 60_000;
export const RELAY_FALLBACK_PENDING_METRIC = 'OwnerRelayFallbackPending';

export function enqueueContent(client: SQSClient, queueUrl: string) {
  return async (events: ContentEvent[], abortSignal?: AbortSignal) => {
    for (let offset = 0; offset < events.length; offset += BATCH_SIZE) {
      abortSignal?.throwIfAborted();
      const result = await client.send(
        new SendMessageBatchCommand({
          QueueUrl: queueUrl,
          Entries: events.slice(offset, offset + BATCH_SIZE).map((event, index) => ({
            Id: String(index),
            MessageBody: JSON.stringify(event),
          })),
        }),
        { abortSignal },
      );
      if (result.Failed?.length) throw new Error('Some content events could not be queued');
    }
  };
}

type Fallback = Pick<KeyValueStore, 'setIfAbsent' | 'get' | 'listPage' | 'delete'>;
type RelayEvent = { Records: RelayStreamRecord[] } | { replay: true };

export function relayHandler(
  enqueue: ReturnType<typeof enqueueContent>,
  fallback: Fallback,
  {
    now = Date.now,
    reportPending,
  }: { now?: () => number; reportPending?: (pending: boolean) => void } = {},
) {
  return async (event: RelayEvent) => {
    if ('replay' in event) {
      const { keys } = await fallback.listPage(FALLBACK_PREFIX, { limit: 20 });
      reportPending?.(keys.length > 0);
      const deadline = AbortSignal.timeout(15_000);
      for (const key of keys) {
        const batch = await fallback.get<ContentEvent[]>(key);
        if (!batch) continue;
        await enqueue(batch, deadline);
        await fallback.delete(key);
      }
      return;
    }

    const events = event.Records.flatMap(streamEvents);
    try {
      // Leave time to persist events if the queue endpoint hangs.
      await enqueue(events, AbortSignal.timeout(8_000));
    } catch {
      const expiresAt = now() + FALLBACK_TTL_MS;
      const writes: Promise<boolean>[] = [];
      for (let offset = 0; offset < events.length; offset += BATCH_SIZE) {
        const batch = events.slice(offset, offset + BATCH_SIZE);
        const key = FALLBACK_PREFIX + sha256Hex(JSON.stringify(batch));
        writes.push(fallback.setIfAbsent(key, batch, { expiresAt }));
      }
      // Preserve the entire projection after a partial or ambiguous send.
      // The ingest transaction deduplicates any entries SQS already accepted.
      await Promise.all(writes);
      console.warn('Owner relay saved undelivered events for replay');
    }
  };
}

let relay: ReturnType<typeof relayHandler> | undefined;

export function handler(event: RelayEvent) {
  if (!relay) {
    const queue = process.env.OWNER_INGEST_QUEUE_URL;
    const tableName = process.env.OWNER_RELAY_TABLE_NAME;
    const stage = process.env.STAGE;
    if (!queue || !tableName || !stage) throw new Error('Missing owner relay configuration');
    const fallback = new DynamoKeyValueStore({ client: new DynamoDBClient({}), tableName });
    const logger = createJsonLogger({ stage });
    relay = relayHandler(enqueueContent(new SQSClient({ maxAttempts: 1 }), queue), fallback, {
      reportPending: (pending) =>
        logger.log(
          'info',
          'owner-relay-replay',
          { pending },
          {
            namespace: `LongTweet/${stage}`,
            values: { [RELAY_FALLBACK_PENDING_METRIC]: { value: pending ? 1 : 0, unit: 'Count' } },
          },
        ),
    });
  }
  return relay(event);
}

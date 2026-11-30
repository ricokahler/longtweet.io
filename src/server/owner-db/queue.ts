import { SendMessageBatchCommand, SQSClient } from '@aws-sdk/client-sqs';
import type { DynamoDBStreamEvent } from 'aws-lambda';
import { streamEvents, type ContentEvent } from './events';

export function enqueueContent(client: SQSClient, queueUrl: string) {
  return async (events: ContentEvent[]) => {
    // The SQS batch API accepts at most ten messages in each request.
    for (let offset = 0; offset < events.length; offset += 10) {
      const result = await client.send(
        new SendMessageBatchCommand({
          QueueUrl: queueUrl,
          Entries: events.slice(offset, offset + 10).map((event, index) => ({
            Id: String(index),
            MessageBody: JSON.stringify(event),
          })),
        }),
      );
      if (result.Failed?.length) throw new Error('Some content events could not be queued');
    }
  };
}

const sqs = new SQSClient({});

export async function handler(event: DynamoDBStreamEvent) {
  const queue = process.env.OWNER_INGEST_QUEUE_URL;
  if (!queue) throw new Error('Missing owner ingest queue URL');
  // Retry a failed batch. The SQL event key deduplicates successful sends.
  await enqueueContent(sqs, queue)(event.Records.flatMap(streamEvents));
}

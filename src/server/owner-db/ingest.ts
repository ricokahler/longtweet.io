import type { SQSEvent } from 'aws-lambda';
import { ownerDataApi, parameter, type DataApi } from './data';
import { parseEvent, type ContentEvent } from './events';

export function ingestHandler(db: Pick<DataApi, 'execute'>, now = Date.now) {
  return async (event: SQSEvent | { maintenance: true }) => {
    if ('maintenance' in event) {
      await db.execute('SELECT maintain_owner_database(:now_ms)', [parameter('now_ms', now())]);
      return;
    }
    const batchItemFailures: { itemIdentifier: string }[] = [];
    const changes: ContentEvent[] = [];
    for (const message of event.Records) {
      const change = parseEvent(message.body);
      if (change) changes.push(change);
      else batchItemFailures.push({ itemIdentifier: message.messageId });
    }
    if (changes.length) {
      // Throw on Data API errors so Lambda leaves all messages available
      // for retry, including when the first request wakes the writer.
      await db.execute('SELECT ingest_content_events(CAST(:events AS jsonb))', [
        parameter('events', JSON.stringify(changes)),
      ]);
    }
    return { batchItemFailures };
  };
}

let ingest: ReturnType<typeof ingestHandler> | undefined;
export function handler(event: SQSEvent | { maintenance: true }) {
  return (ingest ??= ingestHandler(ownerDataApi()))(event);
}

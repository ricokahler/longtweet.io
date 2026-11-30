import type { SQSEvent } from 'aws-lambda';
import { dbRequestDeadline, ownerDataApi, parameter, type DataApi } from './data';
import { parseEvent, type ContentEvent } from './events';

function rowError(error: unknown) {
  if (!(error instanceof Error)) return false;
  const code = 'code' in error ? error.code : undefined;
  return (
    (typeof code === 'string' && /^(22|23)[0-9A-Z]{3}$/.test(code)) ||
    /\bSQLState:\s*(22|23)[0-9A-Z]{3}\b/i.test(error.message)
  );
}

export function ingestHandler(db: Pick<DataApi, 'execute'>) {
  type Message = { id: string; change: ContentEvent };
  return async (event: SQSEvent | { maintenance: true }) => {
    if ('maintenance' in event) {
      await db.execute('SELECT maintain_content_rollups()');
      return;
    }
    const batchItemFailures: { itemIdentifier: string }[] = [];
    const changes: Message[] = [];
    for (const message of event.Records) {
      const change = parseEvent(message.body);
      if (change) changes.push({ id: message.messageId, change });
      else batchItemFailures.push({ itemIdentifier: message.messageId });
    }
    async function write(batch: Message[]) {
      try {
        await db.execute('SELECT ingest_content_events(CAST(:events AS jsonb))', [
          parameter('events', JSON.stringify(batch.map(({ change }) => change))),
        ]);
      } catch (error) {
        // An unavailable writer leaves the batch pending. Split only row errors.
        if (!rowError(error)) throw error;
        if (batch.length === 1) {
          const [message] = batch;
          if (message) batchItemFailures.push({ itemIdentifier: message.id });
          return;
        }
        const middle = Math.floor(batch.length / 2);
        await write(batch.slice(0, middle));
        await write(batch.slice(middle));
      }
    }
    if (changes.length) await write(changes);
    return { batchItemFailures };
  };
}

let ingest: ReturnType<typeof ingestHandler> | undefined;
export function handler(event: SQSEvent | { maintenance: true }) {
  return dbRequestDeadline.run(AbortSignal.timeout(18_000), () =>
    (ingest ??= ingestHandler(ownerDataApi()))(event),
  );
}

import type { DynamoDBRecord } from 'aws-lambda';
import type { Provider } from '../../shared/types';

interface EventBase {
  entity_id: string;
  created_at: string;
  occurred_at: string;
  provider: Provider;
  stream_key?: string;
  stream_sequence?: string;
}

export type ContentEvent =
  | (EventBase & { kind: 'post_published' | 'post_deleted'; author_id: string; language: string })
  | (EventBase & { kind: 'account_created' | 'account_deleted' });

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function date(value: unknown) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  const iso = new Date(ms).toISOString();
  return /^[0-9]{4}-/.test(iso) && !iso.startsWith('0000-') ? iso : null;
}

function identifier(value: unknown, max = 200): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= max &&
    value.trim() === value &&
    !Array.from(value).some((character) => {
      const code = character.charCodeAt(0);
      return code < 32 || code === 127 || code === 0xfffe || code === 0xffff;
    }) &&
    Buffer.from(value, 'utf8').toString('utf8') === value
  );
}

function streamSequence(value: unknown): value is string {
  return typeof value === 'string' && /^\d{1,40}$/.test(value);
}

function projectEvent(
  partition: string,
  id: string,
  value: unknown,
  occurred: string,
  removed = false,
): ContentEvent | null {
  const row = object(value);
  if (!row || row.id !== id || !identifier(id)) return null;
  const created = date(row.createdAt);
  const provider = row.provider;
  if (!created || (provider !== 'x' && provider !== 'local')) return null;
  const event: EventBase = { entity_id: id, created_at: created, occurred_at: occurred, provider };
  if (partition === 'users')
    return { ...event, kind: removed ? 'account_deleted' : 'account_created' };
  if (
    partition === 'posts' &&
    identifier(row.authorId) &&
    typeof row.lang === 'string' &&
    /^[a-zA-Z0-9-]{1,64}$/.test(row.lang)
  ) {
    return {
      ...event,
      kind: removed ? 'post_deleted' : 'post_published',
      author_id: row.authorId,
      language: row.lang,
    };
  }
  return null;
}

function live(value: unknown): boolean {
  const row = object(value);
  return Boolean(row && !('deleted' in row) && row.state !== 'publishing');
}

function image(value: string | undefined): unknown {
  if (value === undefined) return null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new Error('Malformed content stream record');
  }
}

export function streamEvents(record: DynamoDBRecord): ContentEvent[] {
  const stream = record.dynamodb;
  const pk = stream?.Keys?.pk?.S;
  const id = stream?.Keys?.sk?.S;
  if (pk !== 'posts' && pk !== 'users') return [];
  const seconds = stream?.ApproximateCreationDateTime;
  const sequence = stream?.SequenceNumber;
  if (
    seconds === undefined ||
    !identifier(id) ||
    !identifier(record.eventSourceARN, 512) ||
    !streamSequence(sequence)
  )
    throw new Error('Incomplete content stream record');
  const streamKey = `${record.eventSourceARN}/${pk}/${id}`;
  if (!identifier(streamKey, 512)) throw new Error('Invalid content stream key');
  const occurred = new Date(seconds * 1000).toISOString();
  const before = image(stream?.OldImage?.v?.S);
  const after = image(stream?.NewImage?.v?.S);
  const identify = (event: ContentEvent | null): ContentEvent[] =>
    event
      ? [
          {
            ...event,
            stream_key: streamKey,
            stream_sequence: sequence,
          },
        ]
      : [];

  if (pk === 'posts') {
    if (!live(before) && live(after)) {
      return identify(projectEvent(pk, id, after, occurred));
    }
    // The migration can restore a publishing claim before removing it.
    // Only a post with a corresponding published event counts as deleted.
    const previous = object(before);
    if (
      (live(before) || (previous?._migration && after === null)) &&
      (after === null || object(after)?.deleted === true)
    ) {
      const published = snapshotEvent(pk, id, before);
      return [
        ...(published ? [published] : []),
        ...identify(projectEvent(pk, id, before, occurred, true)),
      ];
    }
    return [];
  }

  if (object(before)?.createdAt === object(after)?.createdAt) return [];
  return [
    ...identify(projectEvent(pk, id, before, occurred, true)),
    ...identify(projectEvent(pk, id, after, occurred)),
  ];
}

export function snapshotEvent(
  partition: 'users' | 'posts',
  id: string,
  value: unknown,
): ContentEvent | null {
  if (partition === 'posts' && !live(value)) return null;
  const created = date(object(value)?.createdAt);
  return created ? projectEvent(partition, id, value, created) : null;
}

export function parseEvent(body: string): ContentEvent | null {
  let value: unknown;
  try {
    value = JSON.parse(body) as unknown;
  } catch {
    return null;
  }
  const row = object(value);
  if (!row || !identifier(row.entity_id)) return null;
  const occurred = date(row.occurred_at);
  if (!occurred) return null;
  const kind = row.kind;
  if (
    kind !== 'post_published' &&
    kind !== 'post_deleted' &&
    kind !== 'account_created' &&
    kind !== 'account_deleted'
  )
    return null;
  const event = projectEvent(
    kind.startsWith('post_') ? 'posts' : 'users',
    row.entity_id,
    {
      id: row.entity_id,
      createdAt: row.created_at,
      provider: row.provider,
      authorId: row.author_id,
      lang: row.language,
    },
    occurred,
    kind === 'post_deleted' || kind === 'account_deleted',
  );
  if (!event || (row.stream_key === undefined && row.stream_sequence === undefined)) return event;
  if (!identifier(row.stream_key, 512) || !streamSequence(row.stream_sequence)) return null;
  return { ...event, stream_key: row.stream_key, stream_sequence: row.stream_sequence };
}

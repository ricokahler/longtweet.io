import type { KeyValueStore } from '../adapters/types';
import { mapLimit } from '../posts/store';
import { snapshotEvent, type ContentEvent } from '../owner-db/events';

export async function backfillContentEvents(
  kv: Pick<KeyValueStore, 'get' | 'listPage'>,
  send: (events: ContentEvent[]) => Promise<void>,
) {
  for (const partition of ['users', 'posts'] as const) {
    const prefix = partition + '/';
    let after: string | null = null;
    do {
      const page = await kv.listPage(prefix, { limit: 100, after });
      const events = await mapLimit(page.keys, 8, async (key) =>
        snapshotEvent(partition, key.slice(prefix.length), await kv.get(key)),
      );
      await send(events.filter((event): event is ContentEvent => event !== null));
      after = page.next;
    } while (after);
  }
}

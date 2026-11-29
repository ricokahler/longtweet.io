import {
  assertValidKey,
  assertValidPrefix,
  isDirectChild,
  isExpired,
  type BlobStore,
  type KeyValueStore,
  type KvSetOptions,
  type Storage,
} from './types';

/** Runs synchronous work and reports its errors as a rejected promise, like the async adapters. */
function attempt<T>(work: () => T): Promise<T> {
  try {
    return Promise.resolve(work());
  } catch (error) {
    return Promise.reject(error instanceof Error ? error : new Error(String(error)));
  }
}

interface Entry {
  json: string;
  expiresAt?: number;
}

export class MemoryKeyValueStore implements KeyValueStore {
  readonly #items = new Map<string, Entry>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  #live(key: string): Entry | undefined {
    const entry = this.#items.get(key);
    if (!entry) return undefined;
    if (isExpired(entry.expiresAt, this.#now())) {
      this.#items.delete(key);
      return undefined;
    }
    return entry;
  }

  get<T>(key: string): Promise<T | null> {
    return attempt(() => {
      assertValidKey(key);
      const entry = this.#live(key);
      return entry ? (JSON.parse(entry.json) as T) : null;
    });
  }

  set<T>(key: string, value: T, options?: KvSetOptions): Promise<void> {
    return attempt(() => {
      assertValidKey(key);
      const entry: Entry = { json: JSON.stringify(value) };
      if (options?.expiresAt !== undefined) entry.expiresAt = options.expiresAt;
      this.#items.set(key, entry);
    });
  }

  async setIfAbsent<T>(key: string, value: T, options?: KvSetOptions): Promise<boolean> {
    assertValidKey(key);
    if (this.#live(key)) return false;
    await this.set(key, value, options);
    return true;
  }

  delete(key: string): Promise<void> {
    return attempt(() => {
      assertValidKey(key);
      this.#items.delete(key);
    });
  }

  list(prefix: string): Promise<string[]> {
    return attempt(() => {
      assertValidPrefix(prefix);
      return [...this.#items.keys()]
        .filter((key) => isDirectChild(key, prefix) && this.#live(key))
        .sort();
    });
  }
}

export class MemoryBlobStore implements BlobStore {
  readonly #items = new Map<string, Uint8Array>();

  put(key: string, body: string | Uint8Array): Promise<void> {
    return attempt(() => {
      assertValidKey(key);
      const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body.slice();
      this.#items.set(key, bytes);
    });
  }

  get(key: string): Promise<Uint8Array | null> {
    return attempt(() => {
      assertValidKey(key);
      const bytes = this.#items.get(key);
      return bytes ? bytes.slice() : null;
    });
  }

  delete(key: string): Promise<void> {
    return attempt(() => {
      assertValidKey(key);
      this.#items.delete(key);
    });
  }

  keys(): string[] {
    return [...this.#items.keys()].sort();
  }
}

export function createMemoryStorage(now?: () => number): Storage & {
  kv: MemoryKeyValueStore;
  blobs: MemoryBlobStore;
} {
  return { kv: new MemoryKeyValueStore(now), blobs: new MemoryBlobStore() };
}

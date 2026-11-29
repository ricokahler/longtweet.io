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
    assertValidKey(key);
    const entry = this.#live(key);
    return Promise.resolve(entry ? (JSON.parse(entry.json) as T) : null);
  }

  set<T>(key: string, value: T, options?: KvSetOptions): Promise<void> {
    assertValidKey(key);
    const entry: Entry = { json: JSON.stringify(value) };
    if (options?.expiresAt !== undefined) entry.expiresAt = options.expiresAt;
    this.#items.set(key, entry);
    return Promise.resolve();
  }

  async setIfAbsent<T>(key: string, value: T, options?: KvSetOptions): Promise<boolean> {
    assertValidKey(key);
    if (this.#live(key)) return false;
    await this.set(key, value, options);
    return true;
  }

  delete(key: string): Promise<void> {
    assertValidKey(key);
    this.#items.delete(key);
    return Promise.resolve();
  }

  list(prefix: string): Promise<string[]> {
    assertValidPrefix(prefix);
    const keys = [...this.#items.keys()]
      .filter((key) => isDirectChild(key, prefix) && this.#live(key))
      .sort();
    return Promise.resolve(keys);
  }
}

export class MemoryBlobStore implements BlobStore {
  readonly #items = new Map<string, Uint8Array>();

  put(key: string, body: string | Uint8Array): Promise<void> {
    assertValidKey(key);
    const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body.slice();
    this.#items.set(key, bytes);
    return Promise.resolve();
  }

  get(key: string): Promise<Uint8Array | null> {
    assertValidKey(key);
    const bytes = this.#items.get(key);
    return Promise.resolve(bytes ? bytes.slice() : null);
  }

  delete(key: string): Promise<void> {
    assertValidKey(key);
    this.#items.delete(key);
    return Promise.resolve();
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

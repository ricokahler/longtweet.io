import {
  assertValidKey,
  assertValidPrefix,
  canonicalJson,
  isDirectChild,
  isExpired,
  md5Etag,
  newVersion,
  toBytes,
  type BlobObject,
  type BlobPutOptions,
  type BlobStore,
  type BlobWriteOptions,
  type KeyValueStore,
  type KvSetOptions,
  type Storage,
  type Versioned,
} from './types';

// In-process stores for unit tests. Every operation runs synchronously inside
// one call, so the conditional operations are trivially atomic.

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
  version: string;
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

  #write(key: string, value: unknown, options?: KvSetOptions): void {
    const entry: Entry = { json: canonicalJson(value), version: newVersion() };
    if (options?.expiresAt !== undefined) entry.expiresAt = options.expiresAt;
    this.#items.set(key, entry);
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
      this.#write(key, value, options);
    });
  }

  setIfAbsent<T>(key: string, value: T, options?: KvSetOptions): Promise<boolean> {
    return attempt(() => {
      assertValidKey(key);
      if (this.#live(key)) return false;
      this.#write(key, value, options);
      return true;
    });
  }

  getVersioned<T>(key: string): Promise<Versioned<T> | null> {
    return attempt(() => {
      assertValidKey(key);
      const entry = this.#live(key);
      return entry ? { value: JSON.parse(entry.json) as T, version: entry.version } : null;
    });
  }

  setIfVersion<T>(
    key: string,
    value: T,
    version: string,
    options?: KvSetOptions,
  ): Promise<boolean> {
    return attempt(() => {
      assertValidKey(key);
      if (this.#live(key)?.version !== version) return false;
      this.#write(key, value, options);
      return true;
    });
  }

  take<T>(key: string): Promise<T | null> {
    return attempt(() => {
      assertValidKey(key);
      const entry = this.#live(key);
      this.#items.delete(key);
      return entry ? (JSON.parse(entry.json) as T) : null;
    });
  }

  setIfValue<T>(key: string, expected: T, value: T, options?: KvSetOptions): Promise<boolean> {
    return attempt(() => {
      assertValidKey(key);
      if (this.#live(key)?.json !== canonicalJson(expected)) return false;
      this.#write(key, value, options);
      return true;
    });
  }

  deleteIfValue<T>(key: string, expected: T): Promise<boolean> {
    return attempt(() => {
      assertValidKey(key);
      if (this.#live(key)?.json !== canonicalJson(expected)) return false;
      this.#items.delete(key);
      return true;
    });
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
  readonly #items = new Map<string, BlobObject>();

  #store(key: string, body: string | Uint8Array, options: BlobPutOptions = {}): void {
    const bytes = toBytes(body).slice();
    this.#items.set(key, {
      body: bytes,
      etag: md5Etag(bytes),
      metadata: { ...options.metadata },
      ...(options.contentType ? { contentType: options.contentType } : {}),
      ...(options.cacheControl ? { cacheControl: options.cacheControl } : {}),
    });
  }

  put(key: string, body: string | Uint8Array, options?: BlobPutOptions): Promise<void> {
    return attempt(() => {
      assertValidKey(key);
      this.#store(key, body, options);
    });
  }

  get(key: string): Promise<Uint8Array | null> {
    return attempt(() => {
      assertValidKey(key);
      return this.#items.get(key)?.body.slice() ?? null;
    });
  }

  delete(key: string): Promise<void> {
    return attempt(() => {
      assertValidKey(key);
      this.#items.delete(key);
    });
  }

  read(key: string): Promise<BlobObject | null> {
    return attempt(() => {
      assertValidKey(key);
      const item = this.#items.get(key);
      return item ? { ...item, body: item.body.slice(), metadata: { ...item.metadata } } : null;
    });
  }

  write(key: string, body: string | Uint8Array, options: BlobWriteOptions): Promise<boolean> {
    return attempt(() => {
      assertValidKey(key);
      const current = this.#items.get(key);
      if (options.ifNoneMatch === '*' && current) return false;
      if (options.ifMatch !== undefined && current?.etag !== options.ifMatch) return false;
      this.#store(key, body, options);
      return true;
    });
  }

  putIfAbsent(key: string, body: string | Uint8Array, options?: BlobPutOptions): Promise<boolean> {
    return this.write(key, body, { ...options, ifNoneMatch: '*' });
  }

  deleteIfMatch(key: string, etag: string): Promise<boolean> {
    return attempt(() => {
      assertValidKey(key);
      if (this.#items.get(key)?.etag !== etag) return false;
      this.#items.delete(key);
      return true;
    });
  }

  keys(): string[] {
    return [...this.#items.keys()].sort();
  }

  /** Metadata a test can inspect (content type, cache control). */
  options(key: string): BlobPutOptions | undefined {
    const item = this.#items.get(key);
    return item
      ? { contentType: item.contentType, cacheControl: item.cacheControl, metadata: item.metadata }
      : undefined;
  }
}

export function createMemoryStorage(now?: () => number): Storage & {
  kv: MemoryKeyValueStore;
  blobs: MemoryBlobStore;
} {
  return { kv: new MemoryKeyValueStore(now), blobs: new MemoryBlobStore() };
}

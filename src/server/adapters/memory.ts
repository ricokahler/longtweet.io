import {
  assertValidKey,
  assertValidPage,
  assertValidPrefix,
  assertValidTransaction,
  canonicalJson,
  firstFailure,
  isDirectChild,
  isExpired,
  md5Etag,
  newBlobVersionId,
  newVersion,
  pageOfKeys,
  toBytes,
  type BlobObject,
  type BlobPutOptions,
  type BlobStore,
  type BlobVersionInfo,
  type BlobWriteOptions,
  type KeyValueStore,
  type KvCondition,
  type KvPage,
  type KvPageOptions,
  type KvTransactOp,
  type KvTransactResult,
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

  transact(ops: KvTransactOp[], conditions: KvCondition[] = []): Promise<KvTransactResult> {
    // Checked and applied in one synchronous step: nothing can run in between.
    return attempt(() => {
      assertValidTransaction(ops, conditions);
      const current = (key: string) => {
        const entry = this.#live(key);
        return entry ? (JSON.parse(entry.json) as unknown) : null;
      };
      const failure = firstFailure(ops, conditions, current);
      if (failure) return failure;
      // Every entry is built (and serialized) before any is applied, so a
      // value that cannot be stored fails the whole transaction untouched.
      const prepared = ops.map((op) => {
        if (!('put' in op)) return { key: op.delete, entry: null };
        const entry: Entry = { json: canonicalJson(op.value), version: newVersion() };
        if (op.expiresAt !== undefined) entry.expiresAt = op.expiresAt;
        return { key: op.put, entry };
      });
      for (const { key, entry } of prepared) {
        if (entry) this.#items.set(key, entry);
        else this.#items.delete(key);
      }
      return { ok: true };
    });
  }

  listPage(prefix: string, options: KvPageOptions): Promise<KvPage> {
    return attempt(() => {
      const after = assertValidPage(prefix, options);
      const keys = [...this.#items.keys()].filter(
        (key) => isDirectChild(key, prefix) && this.#live(key),
      );
      return pageOfKeys(keys, options.limit, after);
    });
  }
}

interface MemoryBlobVersion extends BlobObject {
  versionId: string;
}

/**
 * Each key holds an ordered list of versions, oldest first; the last one is
 * current. Every write adds a version; delete and deleteIfMatch drop the key
 * with its history (S3 would keep a delete marker on top: the key is gone
 * either way, and versions written before it cannot become current again).
 */
export class MemoryBlobStore implements BlobStore {
  readonly #items = new Map<string, MemoryBlobVersion[]>();

  #current(key: string): MemoryBlobVersion | undefined {
    return this.#items.get(key)?.at(-1);
  }

  #store(key: string, body: string | Uint8Array, options: BlobPutOptions = {}): string {
    const bytes = toBytes(body).slice();
    const version: MemoryBlobVersion = {
      body: bytes,
      etag: md5Etag(bytes),
      versionId: newBlobVersionId(),
      metadata: { ...options.metadata },
      ...(options.contentType ? { contentType: options.contentType } : {}),
      ...(options.cacheControl ? { cacheControl: options.cacheControl } : {}),
    };
    this.#items.set(key, [...(this.#items.get(key) ?? []), version]);
    return version.versionId;
  }

  /** The new version's id, or null when the condition fails. */
  #conditionalStore(
    key: string,
    body: string | Uint8Array,
    options: BlobWriteOptions,
  ): string | null {
    assertValidKey(key);
    const current = this.#current(key);
    if (options.ifNoneMatch === '*' && current) return null;
    if (options.ifMatch !== undefined && current?.etag !== options.ifMatch) return null;
    return this.#store(key, body, options);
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
      return this.#current(key)?.body.slice() ?? null;
    });
  }

  delete(key: string): Promise<void> {
    return attempt(() => {
      assertValidKey(key);
      this.#items.delete(key);
    });
  }

  read(key: string, versionId?: string): Promise<BlobObject | null> {
    return attempt(() => {
      assertValidKey(key);
      const item =
        versionId === undefined
          ? this.#current(key)
          : this.#items.get(key)?.find((v) => v.versionId === versionId);
      return item ? { ...item, body: item.body.slice(), metadata: { ...item.metadata } } : null;
    });
  }

  write(key: string, body: string | Uint8Array, options: BlobWriteOptions): Promise<boolean> {
    return attempt(() => this.#conditionalStore(key, body, options) !== null);
  }

  writeVersion(
    key: string,
    body: string | Uint8Array,
    options: BlobWriteOptions = {},
  ): Promise<{ versionId: string } | null> {
    return attempt(() => {
      const versionId = this.#conditionalStore(key, body, options);
      return versionId === null ? null : { versionId };
    });
  }

  deleteVersion(key: string, versionId: string): Promise<void> {
    return attempt(() => {
      assertValidKey(key);
      const versions = this.#items.get(key);
      if (!versions) return;
      const remaining = versions.filter((v) => v.versionId !== versionId);
      if (remaining.length > 0) this.#items.set(key, remaining);
      else this.#items.delete(key);
    });
  }

  listVersions(key: string): Promise<BlobVersionInfo[]> {
    return attempt(() => {
      assertValidKey(key);
      const versions = this.#items.get(key) ?? [];
      return versions
        .map((version, index) => ({
          versionId: version.versionId,
          current: index === versions.length - 1,
          metadata: { ...version.metadata },
        }))
        .reverse();
    });
  }

  putIfAbsent(key: string, body: string | Uint8Array, options?: BlobPutOptions): Promise<boolean> {
    return this.write(key, body, { ...options, ifNoneMatch: '*' });
  }

  deleteIfMatch(key: string, etag: string): Promise<boolean> {
    return attempt(() => {
      assertValidKey(key);
      if (this.#current(key)?.etag !== etag) return false;
      this.#items.delete(key);
      return true;
    });
  }

  keys(): string[] {
    return [...this.#items.keys()].sort();
  }

  /** Version ids of a key, oldest first (for tests). */
  versionIds(key: string): string[] {
    return (this.#items.get(key) ?? []).map((v) => v.versionId);
  }

  /** Metadata a test can inspect (content type, cache control). */
  options(key: string): BlobPutOptions | undefined {
    const item = this.#current(key);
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

// Storage interfaces. Kept deliberately small so each backend is easy to
// implement and to test against the same contract (tests/storage-contract.ts).
//
// Implementations:
//   memory.ts    in-process, for unit tests
//   fs.ts        files under ./data, for local development and e2e tests
//   dynamodb.ts  DynamoDB (KeyValueStore) on AWS
//   s3.ts        S3 (BlobStore) on AWS

/** Binary objects by key. Used for rendered post pages and post bodies. */
export interface BlobStore {
  put(key: string, body: string | Uint8Array, options?: BlobPutOptions): Promise<void>;
  /** Returns null when the key does not exist. */
  get(key: string): Promise<Uint8Array | null>;
  /** Deleting a missing key is not an error. */
  delete(key: string): Promise<void>;
}

export interface BlobPutOptions {
  contentType?: string;
  cacheControl?: string;
}

export interface KvSetOptions {
  /** Epoch milliseconds. Expired items behave as if they were deleted. */
  expiresAt?: number;
}

/** JSON documents by key. Keys are segments joined by "/". */
export interface KeyValueStore {
  /** Returns null when the key does not exist or has expired. */
  get<T>(key: string): Promise<T | null>;
  set<T>(key: string, value: T, options?: KvSetOptions): Promise<void>;
  /**
   * Writes only if the key does not exist (or has expired). Returns false
   * when the key was already taken. Used for unique handles and post ids.
   */
  setIfAbsent<T>(key: string, value: T, options?: KvSetOptions): Promise<boolean>;
  /** Deleting a missing key is not an error. */
  delete(key: string): Promise<void>;
  /**
   * Lists the keys directly under a prefix that ends with "/", sorted
   * ascending. Deeper keys (with another "/" after the prefix) are not
   * included. On DynamoDB this is a single Query on one partition.
   */
  list(prefix: string): Promise<string[]>;
}

export interface Storage {
  kv: KeyValueStore;
  blobs: BlobStore;
}

export function assertValidKey(key: string): void {
  if (key.length === 0 || key.length > 512) {
    throw new Error('Storage key must be 1 to 512 characters');
  }
  if (key.startsWith('/') || key.endsWith('/') || key.includes('//')) {
    throw new Error(`Invalid storage key: ${key}`);
  }
  for (const part of key.split('/')) {
    if (part === '.' || part === '..') {
      throw new Error(`Invalid storage key: ${key}`);
    }
  }
}

export function assertValidPrefix(prefix: string): void {
  if (!prefix.endsWith('/') || prefix.startsWith('/') || prefix.includes('//')) {
    throw new Error(`List prefix must end with "/": ${prefix}`);
  }
}

/** True when `key` sits directly under `prefix` (no further "/"). */
export function isDirectChild(key: string, prefix: string): boolean {
  return key.startsWith(prefix) && !key.slice(prefix.length).includes('/');
}

export function isExpired(expiresAt: number | undefined, now: number): boolean {
  return expiresAt !== undefined && expiresAt <= now;
}

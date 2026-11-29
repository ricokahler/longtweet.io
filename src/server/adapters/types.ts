import { createHash, randomBytes } from 'node:crypto';

// Storage interfaces. Kept deliberately small so each backend is easy to
// implement and to test against the same contract (tests/storage-contract.ts).
//
// Implementations:
//   memory.ts    in-process, for unit tests
//   fs.ts        files under ./data, for local development and e2e tests
//   dynamodb.ts  DynamoDB (KeyValueStore) on AWS
//   s3.ts        S3 (BlobStore) on AWS
//
// Besides plain get/set/delete, both stores offer put-if-absent and
// compare-and-set (versioned writes), and the key-value store an atomic
// take. Account deletion, publishing, sign-in and the migration of 2020 posts
// rely on them for correctness under concurrency.

/** Binary objects by key. Used for rendered post pages, post bodies and exports. */
export interface BlobStore {
  put(key: string, body: string | Uint8Array, options?: BlobPutOptions): Promise<void>;
  /** Returns null when the key does not exist. */
  get(key: string): Promise<Uint8Array | null>;
  /** Deleting a missing key is not an error. */
  delete(key: string): Promise<void>;
  /** The body with its ETag and metadata (S3: GetObject ETag and x-amz-meta-*). */
  read(key: string): Promise<BlobObject | null>;
  /**
   * A conditional put. With ifNoneMatch '*' it writes only if the key does
   * not exist; with ifMatch only if the object still has that ETag
   * (compare-and-set). Returns false when the condition fails (S3: 412).
   */
  write(key: string, body: string | Uint8Array, options: BlobWriteOptions): Promise<boolean>;
  /** Writes only if the key does not exist. Same as write with ifNoneMatch '*'. */
  putIfAbsent(key: string, body: string | Uint8Array, options?: BlobPutOptions): Promise<boolean>;
  /** Deletes only if the object still has this ETag (S3: DeleteObject If-Match). */
  deleteIfMatch(key: string, etag: string): Promise<boolean>;
  /**
   * Like write, but every successful write is a new version and its id is
   * returned (S3: PutObject's VersionId on a versioned bucket). Null when the
   * condition fails. Throws when the store cannot name the version (an S3
   * bucket without versioning): such a write must be treated as ambiguous.
   */
  writeVersion(
    key: string,
    body: string | Uint8Array,
    options?: BlobWriteOptions,
  ): Promise<{ versionId: string } | null>;
  /**
   * Permanently removes exactly this version (S3: DeleteObject with
   * VersionId). If it was current, the version before it becomes current, or
   * the key disappears when there is none; any other version is untouched.
   * A missing version (or key) is not an error. A write with the same bytes
   * is still its own version, so it survives.
   */
  deleteVersion(key: string, versionId: string): Promise<void>;
}

export interface BlobObject {
  body: Uint8Array;
  /** Quoted, like S3: the MD5 of the body for single-part uploads. */
  etag: string;
  /**
   * The id of the current version: every write makes a new one, even with
   * the same bytes. Always set by the memory and fs stores; on S3 it is
   * GetObject's VersionId, absent when the bucket is not versioned.
   */
  versionId?: string;
  metadata: Record<string, string>;
  contentType?: string;
  cacheControl?: string;
}

/** A value with an opaque version that changes on every write. */
export interface Versioned<T> {
  value: T;
  version: string;
}

export interface BlobPutOptions {
  contentType?: string;
  cacheControl?: string;
  /** User metadata (S3: x-amz-meta-*). Lowercase keys, string values. */
  metadata?: Record<string, string>;
}

export interface BlobWriteOptions extends BlobPutOptions {
  ifNoneMatch?: '*';
  ifMatch?: string;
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
  /** The value and its current version, or null when missing or expired. */
  getVersioned<T>(key: string): Promise<Versioned<T> | null>;
  /**
   * Compare-and-set: writes only if the key still has `version` (and has not
   * expired). Returns false otherwise (DynamoDB: a ConditionExpression).
   */
  setIfVersion<T>(key: string, value: T, version: string, options?: KvSetOptions): Promise<boolean>;
  /**
   * Atomically deletes the key and returns the value it had. When several
   * callers race, at most one gets the value; the others get null. Expired
   * values are deleted and reported as null.
   */
  take<T>(key: string): Promise<T | null>;
  /**
   * Compare-and-set by value: writes only if the stored value still equals
   * `expected` (as get() returned it; compared as canonical JSON, so key
   * order does not matter). Returns false otherwise.
   */
  setIfValue<T>(key: string, expected: T, value: T, options?: KvSetOptions): Promise<boolean>;
  /** Deletes only if the stored value still equals `expected`. */
  deleteIfValue<T>(key: string, expected: T): Promise<boolean>;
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

/** A fresh opaque version string. */
export function newVersion(): string {
  return globalThis.crypto.randomUUID();
}

/** An opaque blob version id: URL- and file-name-safe. */
export function newBlobVersionId(): string {
  return randomBytes(18).toString('base64url');
}

export const BLOB_VERSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * JSON with object keys sorted at every level, so two equal values always
 * serialize to the same string. Stored values use it, which lets DynamoDB
 * compare a stored value to an expected one with a plain condition.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) => {
    if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
      const record = inner as Record<string, unknown>;
      // Sorted insertion; JavaScript still puts integer-like keys first, in
      // numeric order, which is just as deterministic.
      return Object.fromEntries(
        Object.keys(record)
          .sort()
          .map((k) => [k, record[k]]),
      );
    }
    return inner;
  });
}

/** Quoted MD5 of a body, the way S3 reports a single-part ETag. */
export function md5Etag(body: Uint8Array): string {
  return `"${createHash('md5').update(body).digest('hex')}"`;
}

export function toBytes(body: string | Uint8Array): Uint8Array {
  return typeof body === 'string' ? new TextEncoder().encode(body) : body;
}

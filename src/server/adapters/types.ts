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
  /** The body with its ETag and metadata. If specified, reads exactly this version. */
  read(key: string, versionId?: string, abortSignal?: AbortSignal): Promise<BlobObject | null>;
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
  /**
   * The key's stored versions, newest first, each with its metadata. Real
   * versions of exactly this key only; [] for a key that has none. At most
   * one is current, and none when the key is deleted on top of its versions
   * (S3: a delete marker is the latest). S3: ListObjectVersions, then a
   * HeadObject per version for its metadata.
   */
  listVersions(
    key: string,
    abortSignal?: AbortSignal,
    includeDeleteMarkers?: boolean,
  ): Promise<BlobVersionInfo[]>;
}

export interface BlobVersionInfo {
  versionId: string;
  current: boolean;
  metadata: Record<string, string>;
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
  abortSignal?: AbortSignal;
  /** Keep the S3 status code available to a caller recording a receipt. */
  preserveS3Error?: boolean;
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
  /**
   * One bounded page of the same listing: at most `limit` keys after the
   * key `after` (exclusive; it does not have to exist any more), in
   * ascending order of the keys' UTF-8 bytes. `next` is the key to pass as
   * `after` for the following page, or null when this page was the last.
   * Work is proportional to the page, not to the whole listing (DynamoDB: a
   * Query with Limit and ExclusiveStartKey), so callers with a time budget
   * use this instead of list().
   */
  listPage(prefix: string, options: KvPageOptions): Promise<KvPage>;
  /**
   * All or nothing: every op is applied, or none is, and nothing is written
   * for a condition. Fails (with which item) when an op's own condition or a
   * condition does not hold. At most 25 items (ops plus conditions), each on
   * a different key. DynamoDB: TransactWriteItems with Put, Delete and
   * ConditionCheck items. memory and fs: under every involved key's lock,
   * taken in sorted order; on fs a crash in the middle of applying two or
   * more writes can leave some of them applied (one write plus conditions
   * cannot be torn).
   */
  transact(ops: KvTransactOp[], conditions?: KvCondition[]): Promise<KvTransactResult>;
}

/**
 * One write of a transaction. put: unconditional, or only if the key is
 * absent (ifAbsent), or only if it holds `ifValue` (as canonical JSON, and
 * not expired). delete: only if the key holds `ifValue`.
 */
export type KvTransactOp =
  | { put: string; value: unknown; ifAbsent?: true; ifValue?: unknown; expiresAt?: number }
  | { delete: string; ifValue: unknown };

/** A check only: the key exists, has not expired, and holds `equals` (canonical JSON). */
export interface KvCondition {
  key: string;
  equals: unknown;
}

/**
 * ok, or the first item (ops before conditions) whose condition did not
 * hold. When several fail, which one is reported depends only on the order.
 */
export type KvTransactResult =
  { ok: true } | { ok: false; reason: 'op' | 'condition'; index: number };

/** The most items one transaction may hold (DynamoDB's limit for TransactWriteItems is 100; we keep 25). */
export const KV_TRANSACT_MAX_ITEMS = 25;

export interface KvPageOptions {
  /** 1 to 1000. */
  limit: number;
  after?: string | null;
}

export interface KvPage {
  keys: string[];
  next: string | null;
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

/** The key an op writes. */
export function opKey(op: KvTransactOp): string {
  return 'put' in op ? op.put : op.delete;
}

/** Checks a transaction's shape: 1 to 25 items, valid and distinct keys, sensible conditions. */
export function assertValidTransaction(ops: KvTransactOp[], conditions: KvCondition[]): void {
  if (ops.length === 0) throw new Error('A transaction needs at least one op');
  if (ops.length + conditions.length > KV_TRANSACT_MAX_ITEMS) {
    throw new Error(`A transaction holds at most ${KV_TRANSACT_MAX_ITEMS} items`);
  }
  const keys = [...ops.map(opKey), ...conditions.map((condition) => condition.key)];
  for (const key of keys) assertValidKey(key);
  if (new Set(keys).size !== keys.length) {
    throw new Error('A transaction may touch each key only once');
  }
  for (const op of ops) {
    if ('put' in op) {
      if (op.value === undefined) throw new Error(`No value to put at ${op.put}`);
      if (op.ifAbsent && op.ifValue !== undefined) {
        throw new Error(`Put at ${op.put}: ifAbsent and ifValue cannot both hold`);
      }
    } else if (op.ifValue === undefined) {
      throw new Error(`Delete at ${op.delete} needs ifValue`);
    }
  }
  for (const condition of conditions) {
    if (condition.equals === undefined)
      throw new Error(`Condition on ${condition.key} needs equals`);
  }
}

/**
 * For stores that apply a transaction themselves: given each key's current
 * value (null when absent or expired), the first item that fails, or null.
 */
export function firstFailure(
  ops: KvTransactOp[],
  conditions: KvCondition[],
  current: (key: string) => unknown,
): KvTransactResult | null {
  const holds = (key: string, expected: unknown) => {
    const value = current(key);
    return value !== null && canonicalJson(value) === canonicalJson(expected);
  };
  for (const [index, op] of ops.entries()) {
    const ok =
      'put' in op
        ? op.ifAbsent
          ? current(op.put) === null
          : op.ifValue === undefined || holds(op.put, op.ifValue)
        : holds(op.delete, op.ifValue);
    if (!ok) return { ok: false, reason: 'op', index };
  }
  for (const [index, condition] of conditions.entries()) {
    if (!holds(condition.key, condition.equals)) return { ok: false, reason: 'condition', index };
  }
  return null;
}

/** Checks listPage arguments; returns the cursor (or null). */
export function assertValidPage(prefix: string, options: KvPageOptions): string | null {
  assertValidPrefix(prefix);
  if (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 1000) {
    throw new Error('A page holds 1 to 1000 keys');
  }
  const after = options.after ?? null;
  if (after !== null) {
    assertValidKey(after);
    if (!isDirectChild(after, prefix)) throw new Error(`Cursor ${after} is not under ${prefix}`);
  }
  return after;
}

/** Ascending by UTF-8 bytes, the order DynamoDB sorts string sort keys in. */
export function compareKeyBytes(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/** Cuts one page out of a full key listing (for stores that list in memory). */
export function pageOfKeys(all: string[], limit: number, after: string | null): KvPage {
  const sorted = [...all].sort(compareKeyBytes);
  const rest = after === null ? sorted : sorted.filter((key) => compareKeyBytes(key, after) > 0);
  const keys = rest.slice(0, limit);
  return { keys, next: rest.length > limit ? (keys.at(-1) ?? null) : null };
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

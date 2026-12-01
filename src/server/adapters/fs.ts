import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  assertValidKey,
  assertValidPage,
  assertValidPrefix,
  assertValidTransaction,
  canonicalJson,
  firstFailure,
  isExpired,
  md5Etag,
  newVersion,
  opKey,
  pageOfKeys,
  toBytes,
  type BlobObject,
  type BlobPutOptions,
  type BlobStore,
  type BlobVersionInfo,
  type BlobWriteOptions,
  BLOB_VERSION_ID_PATTERN,
  newBlobVersionId,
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

// For local development and tests only, never production: on AWS the app
// uses DynamoDB and S3 (dynamodb.ts, s3.ts).
//
// File layout under the data directory:
//   kv/<key>.json            {"v": value, "ver": version, "e": expiresAt?}
//   kv/@tx/<id>.intent       a transaction being committed (see transact)
//   blobs/<key>.blob         the pointer: {"versions": [ids, oldest first]};
//                            the last id is the current version
//   blobs/<key>@<id>.v       one immutable version: a JSON line
//                            {"etag", "contentType", "cacheControl",
//                            "metadata"}, a newline, then the raw bytes
// Earlier layouts of this adapter kept a blob's bytes directly in
// blobs/<key>.blob, later with {"contentType", "cacheControl", "metadata"}
// in blobs/<key>.blob.meta beside it. Such a blob is converted in place the
// first time the key is used: its bytes become the key's first version,
// with the same content type, cache control and metadata, and <key>.blob
// becomes the pointer to it.
// Each key segment is percent-encoded, and capital letters are written as
// "^" plus the lowercase letter, so case-insensitive file systems (macOS,
// Windows) never merge two post ids that differ only in case. "@" is always
// percent-encoded in a segment, so "@tx" and version files never collide
// with a key.
//
// Concurrency. One process uses a data directory at a time: the local
// server holds <dataDir>/.server.pid, an exclusive lock, and so must any
// other tool that writes here (see server-pid.ts). Within that process,
// every operation of a store runs alone, in order, through one queue per
// directory (shared by every store object on it). That makes each
// operation, and each transaction, atomic for everyone else. Files are
// replaced by rename, so a crash never leaves half a file; what a crash
// can leave (a transaction committed but not applied, staged values, temp
// files) is cleaned up once, when the store is first used, before it
// serves anything. ETags are the quoted MD5 of the body, like S3.

export function encodeSegment(segment: string): string {
  return encodeURIComponent(segment)
    .replace(/\*/g, '%2A')
    .replace(/[A-Z]/g, (c) => `^${c.toLowerCase()}`);
}

export function decodeSegment(name: string): string {
  return decodeURIComponent(name.replace(/\^([a-z])/g, (_, c: string) => c.toUpperCase()));
}

function keyToPath(root: string, key: string, suffix: string): string {
  assertValidKey(key);
  const parts = key.split('/').map(encodeSegment);
  const last = parts.pop() ?? '';
  return path.join(root, ...parts, `${last}${suffix}`);
}

function isErrno(error: unknown, code: string): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === code;
}

async function writeTemp(file: string, data: string | Uint8Array): Promise<string> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  await fs.writeFile(temp, data);
  return temp;
}

async function readOrNull(file: string): Promise<Buffer | null> {
  try {
    return await fs.readFile(file);
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return null;
    throw error;
  }
}

/**
 * Runs work one at a time, in the order it was asked for. One per
 * directory and process, and it also carries the directory's recovery
 * state, so every store object on the directory sees the same one.
 */
class Queue {
  #tail: Promise<unknown> = Promise.resolve();
  /**
   * False until leftovers of an earlier crash were dealt with, and again
   * after a failed transaction: then the next operation, from any store
   * object on the directory, recovers first.
   */
  recovered = false;

  run<T>(work: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(work, work);
    this.#tail = result.catch(() => undefined);
    return result;
  }
}

const queues = new Map<string, Queue>();

/** The one queue for a directory in this process, whichever store object asks. */
function queueFor(root: string): Queue {
  const key = path.resolve(root);
  let queue = queues.get(key);
  if (!queue) {
    queue = new Queue();
    queues.set(key, queue);
  }
  return queue;
}

/** One op of a committed transaction; paths relative to the store's root. */
interface IntentOp {
  file: string;
  /** For a put: the staged file that becomes the key's file. */
  staged?: string;
  /** For a delete: the version the key had when the transaction checked it. */
  deleteVersion?: string;
}

interface TransactionIntent {
  ops: IntentOp[];
}

interface StoredValue {
  v: unknown;
  ver?: string;
  e?: number;
}

export class FsKeyValueStore implements KeyValueStore {
  readonly #root: string;
  readonly #now: () => number;
  readonly #queue: Queue;
  readonly #readOnly: boolean;

  /**
   * readOnly: never recovers, sweeps or writes anything; every write
   * throws. Safe beside a running server or an unrecovered crash: reads see
   * only files in place (each replaced by one rename), and an expired value
   * reads as null without being deleted.
   */
  constructor(root: string, now: () => number = Date.now, options: { readOnly?: boolean } = {}) {
    this.#root = root;
    this.#now = now;
    this.#queue = queueFor(root);
    this.#readOnly = options.readOnly === true;
  }

  #writable(): void {
    if (this.#readOnly) throw new Error('This store was opened read-only');
  }

  #file(key: string): string {
    return keyToPath(this.#root, key, '.json');
  }

  get #intents(): string {
    return path.join(this.#root, '@tx');
  }

  /** Every operation: alone in the queue, after recovery. */
  #run<T>(work: () => Promise<T>): Promise<T> {
    return this.#queue.run(async () => {
      if (!this.#readOnly && !this.#queue.recovered) {
        await this.#recover();
        this.#queue.recovered = true;
      }
      return work();
    });
  }

  /**
   * What a crash can leave, dealt with before the store serves anything:
   * a committed transaction (its intent file) is applied; then staged
   * values of transactions that never committed, temp files, and the lock
   * directories and markers of earlier versions of this adapter go.
   */
  async #recover(): Promise<void> {
    const names = await fs.readdir(this.#intents).catch((error: unknown) => {
      if (isErrno(error, 'ENOENT')) return [] as string[];
      throw error;
    });
    for (const name of names.sort()) {
      const file = path.join(this.#intents, name);
      if (name.endsWith('.intent')) {
        const raw = await readOrNull(file);
        if (raw) {
          const intent = JSON.parse(raw.toString('utf8')) as TransactionIntent;
          for (const op of intent.ops) await this.#applyIntentOp(op);
        }
      }
      await fs.rm(file, { force: true });
    }
    await this.#sweep(this.#root);
  }

  async #sweep(dir: string): Promise<void> {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch((error: unknown) => {
      if (isErrno(error, 'ENOENT')) return [];
      throw error;
    });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.endsWith('.lock')) await fs.rm(full, { recursive: true, force: true });
        else await this.#sweep(full);
      } else if (/\.(staged|tx|tmp)$/.test(entry.name)) {
        await fs.rm(full, { force: true });
      }
    }
  }

  /** One op of a committed transaction, applied at most once. */
  async #applyIntentOp(op: IntentOp): Promise<void> {
    const target = path.join(this.#root, op.file);
    if (op.staged !== undefined) {
      try {
        await fs.rename(path.join(this.#root, op.staged), target);
      } catch (error) {
        // Already moved into place before the crash.
        if (!isErrno(error, 'ENOENT')) throw error;
      }
      return;
    }
    // A delete: only while the key still holds the value the transaction
    // saw. Once deleted there is nothing to do.
    const raw = await readOrNull(target);
    if (!raw) return;
    const stored = JSON.parse(raw.toString('utf8')) as StoredValue;
    if ((stored.ver ?? '') === op.deleteVersion) await fs.rm(target, { force: true });
  }

  async #read(file: string): Promise<StoredValue | null> {
    const raw = await readOrNull(file);
    if (!raw) return null;
    const stored = JSON.parse(raw.toString('utf8')) as StoredValue;
    return isExpired(stored.e, this.#now()) ? null : stored;
  }

  #serialize(value: unknown, options?: KvSetOptions): string {
    const stored: StoredValue = { v: value, ver: newVersion() };
    if (options?.expiresAt !== undefined) stored.e = options.expiresAt;
    return JSON.stringify(stored);
  }

  /** Writes the file atomically (one rename). */
  async #replace(file: string, value: unknown, options?: KvSetOptions): Promise<void> {
    const temp = await writeTemp(file, this.#serialize(value, options));
    await fs.rename(temp, file);
  }

  async get<T>(key: string): Promise<T | null> {
    const file = this.#file(key);
    return this.#run(async () => {
      const stored = await this.#read(file);
      return stored ? (stored.v as T) : null;
    });
  }

  async set<T>(key: string, value: T, options?: KvSetOptions): Promise<void> {
    this.#writable();
    const file = this.#file(key);
    return this.#run(() => this.#replace(file, value, options));
  }

  async setIfAbsent<T>(key: string, value: T, options?: KvSetOptions): Promise<boolean> {
    this.#writable();
    const file = this.#file(key);
    return this.#run(async () => {
      if (await this.#read(file)) return false;
      await this.#replace(file, value, options);
      return true;
    });
  }

  async getVersioned<T>(key: string): Promise<Versioned<T> | null> {
    const file = this.#file(key);
    return this.#run(async () => {
      const stored = await this.#read(file);
      return stored ? { value: stored.v as T, version: stored.ver ?? '' } : null;
    });
  }

  async setIfVersion<T>(
    key: string,
    value: T,
    version: string,
    options?: KvSetOptions,
  ): Promise<boolean> {
    this.#writable();
    const file = this.#file(key);
    return this.#run(async () => {
      const current = await this.#read(file);
      if (!current || (current.ver ?? '') !== version) return false;
      await this.#replace(file, value, options);
      return true;
    });
  }

  async take<T>(key: string): Promise<T | null> {
    this.#writable();
    const file = this.#file(key);
    return this.#run(async () => {
      const stored = await this.#read(file);
      await fs.rm(file, { force: true });
      return stored ? (stored.v as T) : null;
    });
  }

  async setIfValue<T>(
    key: string,
    expected: T,
    value: T,
    options?: KvSetOptions,
  ): Promise<boolean> {
    this.#writable();
    const file = this.#file(key);
    return this.#run(async () => {
      const current = await this.#read(file);
      if (!current || canonicalJson(current.v) !== canonicalJson(expected)) return false;
      await this.#replace(file, value, options);
      return true;
    });
  }

  async deleteIfValue<T>(key: string, expected: T): Promise<boolean> {
    this.#writable();
    const file = this.#file(key);
    return this.#run(async () => {
      const current = await this.#read(file);
      if (!current || canonicalJson(current.v) !== canonicalJson(expected)) return false;
      await fs.rm(file, { force: true });
      return true;
    });
  }

  async delete(key: string): Promise<void> {
    this.#writable();
    const file = this.#file(key);
    return this.#run(() => fs.rm(file, { force: true }));
  }

  async list(prefix: string): Promise<string[]> {
    assertValidPrefix(prefix);
    return this.#run(() => this.#list(prefix));
  }

  async #list(prefix: string): Promise<string[]> {
    const segments = prefix.slice(0, -1).split('/').map(encodeSegment);
    const dir = path.join(this.#root, ...segments);
    let names: string[];
    try {
      names = await fs.readdir(dir);
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return [];
      throw error;
    }
    const keys: string[] = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const stored = await this.#read(path.join(dir, name));
      if (stored) keys.push(prefix + decodeSegment(name.slice(0, -'.json'.length)));
    }
    return keys.sort();
  }

  /** Reads the directory (there is no cheaper way on a file system), then cuts the page. */
  async listPage(prefix: string, options: KvPageOptions): Promise<KvPage> {
    const after = assertValidPage(prefix, options);
    return this.#run(async () => pageOfKeys(await this.#list(prefix), options.limit, after));
  }

  /**
   * All or nothing, also across a crash. Alone in the queue:
   *   1. conditions are checked; nothing is written if one fails;
   *   2. each new value is staged in a file of its own;
   *   3. the intent file, listing every op, is written with one rename: the
   *      commit point;
   *   4. the ops are applied, then the intent goes.
   * A crash before 3 leaves the keys as they were (the staged files are
   * removed when the store is next opened); after 3, the next open applies
   * the rest. If a step throws here, the store recovers the same way before
   * its next operation, so a thrown error means "outcome unknown" (as with a
   * lost connection to DynamoDB), and the next read shows all of it or none.
   */
  async transact(ops: KvTransactOp[], conditions: KvCondition[] = []): Promise<KvTransactResult> {
    this.#writable();
    assertValidTransaction(ops, conditions);
    // Everything that can fail on its own is prepared before any write.
    const prepared = ops.map((op) => {
      const file = this.#file(opKey(op));
      if (!('put' in op)) return { op, file, body: null };
      const options = op.expiresAt === undefined ? {} : { expiresAt: op.expiresAt };
      return { op, file, body: this.#serialize(op.value, options) };
    });
    const keys = [...ops.map(opKey), ...conditions.map((condition) => condition.key)];
    return this.#run(async () => {
      const stored = new Map<string, StoredValue | null>();
      for (const key of keys) stored.set(key, await this.#read(this.#file(key)));
      const failure = firstFailure(ops, conditions, (key) => stored.get(key)?.v ?? null);
      if (failure) return failure;
      try {
        const txid = randomBytes(12).toString('hex');
        const relative = (file: string) => path.relative(this.#root, file);
        const intent: TransactionIntent = { ops: [] };
        for (const { op, file, body } of prepared) {
          if (body !== null) {
            const staged = `${file}.${txid}.staged`;
            await fs.mkdir(path.dirname(file), { recursive: true });
            await fs.writeFile(staged, body);
            intent.ops.push({ file: relative(file), staged: relative(staged) });
          } else {
            const current = stored.get(opKey(op));
            intent.ops.push({ file: relative(file), deleteVersion: current?.ver ?? '' });
          }
        }
        const intentFile = path.join(this.#intents, `${txid}.intent`);
        const intentTemp = await writeTemp(intentFile, JSON.stringify(intent));
        await fs.rename(intentTemp, intentFile);
        // Committed.
        for (const op of intent.ops) await this.#applyIntentOp(op);
        await fs.rm(intentFile, { force: true });
        return { ok: true };
      } catch (error) {
        this.#queue.recovered = false;
        throw error;
      }
    });
  }
}

interface BlobVersionHeader {
  etag: string;
  contentType?: string;
  cacheControl?: string;
  metadata?: Record<string, string>;
}

interface BlobPointer {
  versions: string[];
}

const NEWLINE = 0x0a;
const OPEN_BRACE = 0x7b;

/**
 * The version list in a pointer file, or null when the file is not a
 * pointer: then it is a blob from an earlier layout, whose bytes are the
 * blob itself. A pointer is exactly {"versions": [ids]}; nothing the app
 * stores as a blob (pages, post bodies with a "markdown" field, zips) has
 * that shape.
 */
function parsePointer(raw: Buffer): string[] | null {
  if (raw[0] !== OPEN_BRACE) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw.toString('utf8'));
  } catch {
    return null;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const versions = (value as Partial<BlobPointer>).versions;
  if (Object.keys(value).length !== 1 || !Array.isArray(versions)) return null;
  return versions.every((id) => typeof id === 'string' && BLOB_VERSION_ID_PATTERN.test(id))
    ? versions
    : null;
}

/** The id a read-only store gives a blob still in an earlier layout (it has no version file). */
export const EARLIER_LAYOUT_VERSION_ID = 'earlier-layout';

export class FsBlobStore implements BlobStore {
  readonly #root: string;
  /** Writers go one at a time (readers need not: files are replaced by rename). */
  readonly #queue: Queue;
  readonly #readOnly: boolean;

  /**
   * readOnly: writes nothing, ever; every write throws. A blob still in an
   * earlier layout is read in memory, not converted.
   */
  constructor(root: string, options: { readOnly?: boolean } = {}) {
    this.#root = root;
    this.#queue = queueFor(root);
    this.#readOnly = options.readOnly === true;
  }

  #writable(): void {
    if (this.#readOnly) throw new Error('This store was opened read-only');
  }

  /** Read-only: a blob in an earlier layout (raw bytes plus an optional sidecar), parsed in memory. */
  async #earlierLayout(key: string, raw: Buffer): Promise<BlobObject> {
    const sidecarRaw = await readOrNull(`${this.#pointer(key)}.meta`);
    let options: BlobPutOptions = {};
    if (sidecarRaw) {
      try {
        options = JSON.parse(sidecarRaw.toString('utf8')) as BlobPutOptions;
      } catch {
        // An unreadable sidecar costs the content type, never the bytes.
      }
    }
    return {
      body: new Uint8Array(raw),
      etag: md5Etag(raw),
      versionId: EARLIER_LAYOUT_VERSION_ID,
      metadata: options.metadata ?? {},
      ...(options.contentType ? { contentType: options.contentType } : {}),
      ...(options.cacheControl ? { cacheControl: options.cacheControl } : {}),
    };
  }

  /** Read-only: the key's blob if it is still in an earlier layout, else null. */
  async #earlierLayoutObject(key: string): Promise<BlobObject | null> {
    if (!this.#readOnly) return null;
    const raw = await readOrNull(this.#pointer(key));
    return raw && !parsePointer(raw) ? this.#earlierLayout(key, raw) : null;
  }

  /** The pointer file of a key. */
  #pointer(key: string): string {
    return keyToPath(this.#root, key, '.blob');
  }

  /** The file holding one version of a key. */
  #versionFile(key: string, versionId: string): string {
    return keyToPath(this.#root, key, `@${versionId}.v`);
  }

  /**
   * The key's versions, oldest first. Call only while holding the key's
   * turn in the queue: a blob from an earlier layout is converted here.
   */
  async #versions(key: string): Promise<string[]> {
    const raw = await readOrNull(this.#pointer(key));
    if (!raw) return [];
    return parsePointer(raw) ?? [await this.#adopt(key, raw)];
  }

  /**
   * Converts a blob from an earlier layout: its bytes become version one,
   * then the pointer replaces them (one rename), then the sidecar goes. If
   * this stops before the rename, the old file is untouched and the next
   * use starts over; after it, the key is in the current layout.
   */
  async #adopt(key: string, raw: Buffer): Promise<string> {
    const sidecar = `${this.#pointer(key)}.meta`;
    const sidecarRaw = await readOrNull(sidecar);
    let options: BlobPutOptions = {};
    if (sidecarRaw) {
      try {
        options = JSON.parse(sidecarRaw.toString('utf8')) as BlobPutOptions;
      } catch {
        // An unreadable sidecar costs the content type, never the bytes.
      }
    }
    const versionId = await this.#writeVersionFile(key, raw, options);
    await this.#writePointer(key, [versionId]);
    await fs.rm(sidecar, { force: true });
    return versionId;
  }

  /** Swaps the pointer in one rename; an empty list removes the key. */
  async #writePointer(key: string, versions: string[]): Promise<void> {
    const pointer = this.#pointer(key);
    if (versions.length === 0) {
      await fs.rm(pointer, { force: true });
      return;
    }
    const temp = await writeTemp(pointer, JSON.stringify({ versions } satisfies BlobPointer));
    await fs.rename(temp, pointer);
  }

  async #readVersion(key: string, versionId: string): Promise<BlobObject | null> {
    const raw = await readOrNull(this.#versionFile(key, versionId));
    if (!raw) return null;
    const split = raw.indexOf(NEWLINE);
    const header = JSON.parse(raw.subarray(0, split).toString('utf8')) as BlobVersionHeader;
    return {
      body: new Uint8Array(raw.subarray(split + 1)),
      etag: header.etag,
      versionId,
      metadata: header.metadata ?? {},
      ...(header.contentType ? { contentType: header.contentType } : {}),
      ...(header.cacheControl ? { cacheControl: header.cacheControl } : {}),
    };
  }

  /** Writes one immutable version file (committed by a single rename) and returns its id. */
  async #writeVersionFile(
    key: string,
    bytes: Uint8Array,
    options: BlobPutOptions = {},
  ): Promise<string> {
    const versionId = newBlobVersionId();
    const header: BlobVersionHeader = {
      etag: md5Etag(bytes),
      contentType: options.contentType,
      cacheControl: options.cacheControl,
      metadata: options.metadata ?? {},
    };
    const file = this.#versionFile(key, versionId);
    const temp = await writeTemp(
      file,
      Buffer.concat([Buffer.from(`${JSON.stringify(header)}\n`, 'utf8'), bytes]),
    );
    await fs.rename(temp, file);
    return versionId;
  }

  /** Writes a new version and makes it current. Call only from the queue. */
  async #commit(
    key: string,
    versions: string[],
    body: string | Uint8Array,
    options: BlobPutOptions = {},
  ): Promise<string> {
    const versionId = await this.#writeVersionFile(key, toBytes(body), options);
    await this.#writePointer(key, [...versions, versionId]);
    return versionId;
  }

  /**
   * Removes the key and every file of it, including what an interrupted
   * write or conversion left behind (an unreferenced version file, a temp
   * file, a sidecar of an earlier layout).
   */
  async #removeAll(key: string, versions: string[]): Promise<void> {
    await this.#writePointer(key, []);
    for (const id of versions) await fs.rm(this.#versionFile(key, id), { force: true });
    const pointer = this.#pointer(key);
    const base = path.basename(pointer, '.blob').replace(/[.^$*+?()[\]{}|\\]/g, '\\$&');
    // Only this key's files can match: "@" never appears in an encoded
    // segment, and every key's own files end in .blob, .meta, .v or .lock.
    const leftovers = new RegExp(
      `^${base}(@[A-Za-z0-9_-]+\\.v|\\.blob(\\.meta)?)(\\.[0-9a-f]{12}\\.tmp)?$`,
    );
    const dir = path.dirname(pointer);
    const names = await fs.readdir(dir).catch(() => [] as string[]);
    for (const name of names) {
      if (leftovers.test(name) && name !== path.basename(pointer)) {
        await fs.rm(path.join(dir, name), { force: true });
      }
    }
  }

  async #conditionalCommit(
    key: string,
    body: string | Uint8Array,
    options: BlobWriteOptions,
  ): Promise<string | null> {
    return this.#queue.run(async () => {
      const versions = await this.#versions(key);
      const currentId = versions.at(-1);
      const current = currentId ? await this.#readVersion(key, currentId) : null;
      if (options.ifNoneMatch === '*' && current) return null;
      if (options.ifMatch !== undefined && current?.etag !== options.ifMatch) return null;
      return this.#commit(key, versions, body, options);
    });
  }

  async put(key: string, body: string | Uint8Array, options?: BlobPutOptions): Promise<void> {
    this.#writable();
    await this.#queue.run(async () => {
      await this.#commit(key, await this.#versions(key), body, options);
    });
  }

  async get(key: string): Promise<Uint8Array | null> {
    return (await this.read(key))?.body ?? null;
  }

  async delete(key: string): Promise<void> {
    this.#writable();
    await this.#queue.run(async () => {
      const raw = await readOrNull(this.#pointer(key));
      // Nothing to convert first: an earlier layout's files go as they are.
      await this.#removeAll(key, (raw && parsePointer(raw)) ?? []);
    });
  }

  /**
   * The key's versions, oldest first, read without the lock. A blob from an
   * earlier layout is converted first (under the lock), then read again.
   */
  async #versionsForRead(key: string): Promise<string[]> {
    const pointer = this.#pointer(key);
    const raw = await readOrNull(pointer);
    if (!raw) return [];
    const versions = parsePointer(raw);
    if (versions) return versions;
    // Read-only stores never convert (read() and listVersions() handle it first).
    if (this.#readOnly) throw new Error(`${key} changed layout while being read`);
    return this.#queue.run(() => this.#versions(key));
  }

  async read(key: string, versionId?: string): Promise<BlobObject | null> {
    const earlier = await this.#earlierLayoutObject(key);
    if (earlier) return versionId === undefined || versionId === earlier.versionId ? earlier : null;
    if (versionId !== undefined) {
      if (
        !BLOB_VERSION_ID_PATTERN.test(versionId) ||
        !(await this.#versionsForRead(key)).includes(versionId)
      )
        return null;
      return this.#readVersion(key, versionId);
    }
    // No lock: if a writer removes the version between our two reads, the
    // pointer has already moved on, so read it again.
    for (let attempt = 0; attempt < 5; attempt++) {
      const currentId = (await this.#versionsForRead(key)).at(-1);
      if (!currentId) return null;
      const object = await this.#readVersion(key, currentId);
      if (object) return object;
    }
    throw new Error(`Could not read a stable version of ${key}`);
  }

  async listVersions(key: string): Promise<BlobVersionInfo[]> {
    assertValidKey(key);
    const earlier = await this.#earlierLayoutObject(key);
    if (earlier) {
      return [{ versionId: earlier.versionId ?? '', current: true, metadata: earlier.metadata }];
    }
    for (let attempt = 0; attempt < 5; attempt++) {
      const versions = await this.#versionsForRead(key);
      const objects = await Promise.all(versions.map((id) => this.#readVersion(key, id)));
      // A version removed while we were reading: look again.
      if (objects.some((object) => object === null)) continue;
      return objects
        .map((object, index) => ({
          versionId: versions[index] ?? '',
          current: index === versions.length - 1,
          metadata: object?.metadata ?? {},
        }))
        .reverse();
    }
    throw new Error(`Could not read a stable version list of ${key}`);
  }

  async write(key: string, body: string | Uint8Array, options: BlobWriteOptions): Promise<boolean> {
    this.#writable();
    return (await this.#conditionalCommit(key, body, options)) !== null;
  }

  async writeVersion(
    key: string,
    body: string | Uint8Array,
    options: BlobWriteOptions = {},
  ): Promise<{ versionId: string } | null> {
    this.#writable();
    const versionId = await this.#conditionalCommit(key, body, options);
    return versionId === null ? null : { versionId };
  }

  async deleteVersion(key: string, versionId: string): Promise<void> {
    this.#writable();
    assertValidKey(key);
    // An id this store could never have made names no version: nothing to do.
    if (!BLOB_VERSION_ID_PATTERN.test(versionId)) return;
    await this.#queue.run(async () => {
      const versions = await this.#versions(key);
      // Re-point first (to the previous version, or to nothing), then drop
      // the file, so a reader never follows the pointer to a missing file
      // for long.
      if (versions.includes(versionId)) {
        await this.#writePointer(
          key,
          versions.filter((id) => id !== versionId),
        );
      }
      await fs.rm(this.#versionFile(key, versionId), { force: true });
    });
  }

  putIfAbsent(key: string, body: string | Uint8Array, options?: BlobPutOptions): Promise<boolean> {
    return this.write(key, body, { ...options, ifNoneMatch: '*' });
  }

  async deleteIfMatch(key: string, etag: string): Promise<boolean> {
    this.#writable();
    return this.#queue.run(async () => {
      const versions = await this.#versions(key);
      const currentId = versions.at(-1);
      const current = currentId ? await this.#readVersion(key, currentId) : null;
      if (!current || current.etag !== etag) return false;
      await this.#removeAll(key, versions);
      return true;
    });
  }
}

/**
 * readOnly: a view that changes nothing on disk, ever (no recovery, no
 * conversion, every write throws). For tools that look at a data directory
 * without holding its lock, such as a migration dry run.
 */
export function createFsStorage(
  dataDir: string,
  now?: () => number,
  options: { readOnly?: boolean } = {},
): Storage {
  return {
    kv: new FsKeyValueStore(path.join(dataDir, 'kv'), now, options),
    blobs: new FsBlobStore(path.join(dataDir, 'blobs'), options),
  };
}

/**
 * What the key-value store's recovery would act on at its first use, as
 * paths relative to dataDir: every file under kv/@tx (transactions, applied
 * or not), staged, transaction and temp files, and lock directories of
 * earlier versions of this adapter. Only reads directories.
 */
export async function fsRecoveryPending(dataDir: string): Promise<string[]> {
  const kvRoot = path.join(dataDir, 'kv');
  const found: string[] = [];
  const list = (dir: string) =>
    fs.readdir(dir, { withFileTypes: true }).catch((error: unknown) => {
      if (isErrno(error, 'ENOENT')) return [];
      throw error;
    });
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await list(dir)) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (dir === kvRoot && entry.name === '@tx') {
          for (const tx of await list(full)) found.push(path.join(full, tx.name));
        } else if (entry.name.endsWith('.lock')) found.push(full);
        else await walk(full);
      } else if (/\.(staged|tx|tmp)$/.test(entry.name)) {
        found.push(full);
      }
    }
  };
  await walk(kvRoot);
  return found.map((file) => path.relative(dataDir, file)).sort();
}

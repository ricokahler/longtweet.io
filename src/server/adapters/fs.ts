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

// File layout under the data directory:
//   kv/<key>.json            {"v": value, "ver": version, "e": expiresAt?}
//   blobs/<key>.blob         the pointer: {"versions": [ids, oldest first]};
//                            the last id is the current version
//   blobs/<key>@<id>.v       one immutable version: a JSON line
//                            {"etag", "contentType", "cacheControl",
//                            "metadata"}, a newline, then the raw bytes
// Earlier layouts of this adapter kept a blob's bytes directly in
// blobs/<key>.blob, later with {"contentType", "cacheControl", "metadata"}
// in blobs/<key>.blob.meta beside it. Such a blob is converted in place, under
// the key's lock, the first time the key is used: its bytes become the
// key's first version, with the same content type, cache control and
// metadata, and <key>.blob becomes the pointer to it.
// Each key segment is percent-encoded, and capital letters are written as
// "^" plus the lowercase letter, so case-insensitive file systems (macOS,
// Windows) never merge two post ids that differ only in case. "@" is always
// percent-encoded in a segment, so version files never collide with a key.
//
// Every write to a key (set, delete, take and every conditional operation)
// holds that key's lock directory (mkdir is atomic), so a compare-and-set can
// never resurrect a value a concurrent delete or take just removed. Reads
// need no lock: files are replaced by rename. A blob write first commits its
// version file with one rename, then swaps the pointer with another, so a
// crash in between leaves the previous version current (and an orphan file
// that is never read). ETags are the quoted MD5 of the body, like S3. This
// adapter is for local development and tests, in one process or several on
// the same disk.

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

const LOCK_WAIT_MS = 5_000;
const LOCK_STALE_MS = 30_000;

/** Runs `work` while holding a lock directory next to `file`. */
async function withLock<T>(file: string, work: () => Promise<T>): Promise<T> {
  const lock = `${file}.lock`;
  await fs.mkdir(path.dirname(file), { recursive: true });
  const started = Date.now();
  for (;;) {
    try {
      await fs.mkdir(lock);
      break;
    } catch (error) {
      if (!isErrno(error, 'EEXIST')) throw error;
      const stat = await fs.stat(lock).catch(() => null);
      if (stat && Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
        await fs.rm(lock, { recursive: true, force: true });
        continue;
      }
      if (Date.now() - started > LOCK_WAIT_MS) {
        throw new Error(`Timed out waiting for ${lock}`, { cause: error });
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
  try {
    return await work();
  } finally {
    await fs.rm(lock, { recursive: true, force: true });
  }
}

/**
 * Runs `work` while holding the lock of every one of `files`, taken one by
 * one in sorted order: two callers that need overlapping sets of keys always
 * take them in the same order, so neither can wait for the other forever.
 */
async function withLocks<T>(files: readonly string[], work: () => Promise<T>): Promise<T> {
  const sorted = [...new Set(files)].sort();
  const take = (index: number): Promise<T> => {
    const file = sorted[index];
    return file === undefined ? work() : withLock(file, () => take(index + 1));
  };
  return take(0);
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

  constructor(root: string, now: () => number = Date.now) {
    this.#root = root;
    this.#now = now;
  }

  #file(key: string): string {
    return keyToPath(this.#root, key, '.json');
  }

  /** Where transaction intents live; "@" never appears in an encoded key segment. */
  get #intents(): string {
    return path.join(this.#root, '@tx');
  }

  #intentFile(txid: string): string {
    return path.join(this.#intents, `${txid}.intent`);
  }

  /** Under the key's lock, after finishing any transaction a crash left on it. */
  #locked<T>(file: string, work: () => Promise<T>): Promise<T> {
    return withLock(file, async () => {
      await this.#recover(file);
      return work();
    });
  }

  /**
   * A read that never sees half a transaction: when a transaction is under
   * way on the key (its marker is there), wait for the key's lock, finish
   * what a crash may have left, then read.
   */
  async #readFresh(file: string): Promise<StoredValue | null> {
    if (await readOrNull(`${file}.tx`)) {
      await withLock(file, () => this.#recover(file));
    }
    return this.#read(file);
  }

  /**
   * Finishes, or undoes, a transaction that stopped midway on this key. Call
   * while holding the key's lock. With its intent file there, the
   * transaction had committed: every op is applied (each at most once, so
   * this is safe to repeat and to run from several places). Without it, the
   * transaction had not committed: this key's staged file goes.
   */
  async #recover(file: string): Promise<void> {
    const marker = await readOrNull(`${file}.tx`);
    if (!marker) return;
    const txid = marker.toString('utf8').trim();
    if (!/^[0-9a-f]{24}$/.test(txid)) {
      await fs.rm(`${file}.tx`, { force: true });
      return;
    }
    const intentRaw = await readOrNull(this.#intentFile(txid));
    if (!intentRaw) {
      await fs.rm(`${file}.${txid}.staged`, { force: true });
      await this.#dropMarker(file, txid);
      return;
    }
    const intent = JSON.parse(intentRaw.toString('utf8')) as TransactionIntent;
    for (const op of intent.ops) await this.#applyIntentOp(op);
    await fs.rm(this.#intentFile(txid), { force: true });
    for (const op of intent.ops) await this.#dropMarker(path.join(this.#root, op.file), txid);
  }

  /** One op of a committed transaction, applied at most once. */
  async #applyIntentOp(op: IntentOp): Promise<void> {
    const target = path.join(this.#root, op.file);
    if (op.staged !== undefined) {
      try {
        await fs.rename(path.join(this.#root, op.staged), target);
      } catch (error) {
        // Already moved into place (by us before a crash, or another recoverer).
        if (!isErrno(error, 'ENOENT')) throw error;
      }
      return;
    }
    // A delete: only while the key still holds the value the transaction
    // saw. Once deleted, or written again since, there is nothing to do.
    const raw = await readOrNull(target);
    if (!raw) return;
    const stored = JSON.parse(raw.toString('utf8')) as StoredValue;
    if ((stored.ver ?? '') === op.deleteVersion) await fs.rm(target, { force: true });
  }

  async #dropMarker(file: string, txid: string): Promise<void> {
    const marker = await readOrNull(`${file}.tx`);
    if (marker?.toString('utf8').trim() === txid) await fs.rm(`${file}.tx`, { force: true });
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

  async get<T>(key: string): Promise<T | null> {
    const stored = await this.#readFresh(this.#file(key));
    return stored ? (stored.v as T) : null;
  }

  async set<T>(key: string, value: T, options?: KvSetOptions): Promise<void> {
    const file = this.#file(key);
    await this.#locked(file, () => this.#replace(file, value, options));
  }

  /** Writes the file atomically. Call only while holding the key's lock. */
  async #replace(file: string, value: unknown, options?: KvSetOptions): Promise<void> {
    const temp = await writeTemp(file, this.#serialize(value, options));
    await fs.rename(temp, file);
  }

  async setIfAbsent<T>(key: string, value: T, options?: KvSetOptions): Promise<boolean> {
    const file = this.#file(key);
    return this.#locked(file, async () => {
      if (await this.#read(file)) return false;
      await this.#replace(file, value, options);
      return true;
    });
  }

  async getVersioned<T>(key: string): Promise<Versioned<T> | null> {
    const stored = await this.#readFresh(this.#file(key));
    return stored ? { value: stored.v as T, version: stored.ver ?? '' } : null;
  }

  async setIfVersion<T>(
    key: string,
    value: T,
    version: string,
    options?: KvSetOptions,
  ): Promise<boolean> {
    const file = this.#file(key);
    return this.#locked(file, async () => {
      const current = await this.#read(file);
      if (!current || (current.ver ?? '') !== version) return false;
      await this.#replace(file, value, options);
      return true;
    });
  }

  async take<T>(key: string): Promise<T | null> {
    const file = this.#file(key);
    return this.#locked(file, async () => {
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
    const file = this.#file(key);
    return this.#locked(file, async () => {
      const current = await this.#read(file);
      if (!current || canonicalJson(current.v) !== canonicalJson(expected)) return false;
      await this.#replace(file, value, options);
      return true;
    });
  }

  async deleteIfValue<T>(key: string, expected: T): Promise<boolean> {
    const file = this.#file(key);
    return this.#locked(file, async () => {
      const current = await this.#read(file);
      if (!current || canonicalJson(current.v) !== canonicalJson(expected)) return false;
      await fs.rm(file, { force: true });
      return true;
    });
  }

  async delete(key: string): Promise<void> {
    const file = this.#file(key);
    await this.#locked(file, () => fs.rm(file, { force: true }));
  }

  async list(prefix: string): Promise<string[]> {
    assertValidPrefix(prefix);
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
      const stored = await this.#readFresh(path.join(dir, name));
      if (stored) keys.push(prefix + decodeSegment(name.slice(0, -'.json'.length)));
    }
    return keys.sort();
  }

  /**
   * Crash-safe and atomic for readers too:
   *   1. every involved key's lock, in sorted order (and any transaction a
   *      crash left on those keys is finished first);
   *   2. conditions checked; nothing is written if one fails;
   *   3. each new value is staged in its own file, and each written key gets
   *      a marker naming the transaction (readers that see it wait for the
   *      lock);
   *   4. the intent file, listing every op, is written with one rename: the
   *      commit point;
   *   5. the ops are applied, then the intent and the markers go.
   * A crash before 4 leaves the keys as they were (staged files and markers
   * are undone by the next reader or writer); a crash after 4 is rolled
   * forward by the next reader or writer of any involved key. A thrown
   * error therefore means "outcome unknown", as with a lost connection to
   * DynamoDB; the next read shows all of it or none of it.
   */
  async transact(ops: KvTransactOp[], conditions: KvCondition[] = []): Promise<KvTransactResult> {
    assertValidTransaction(ops, conditions);
    // Everything that can fail on its own is prepared before any write.
    const prepared = ops.map((op) => {
      const file = this.#file(opKey(op));
      if (!('put' in op)) return { op, file, body: null };
      const options = op.expiresAt === undefined ? {} : { expiresAt: op.expiresAt };
      return { op, file, body: this.#serialize(op.value, options) };
    });
    const keys = [...ops.map(opKey), ...conditions.map((condition) => condition.key)];
    const files = keys.map((key) => this.#file(key));
    return withLocks(files, async () => {
      for (const file of files) await this.#recover(file);
      const stored = new Map<string, StoredValue | null>();
      for (const [index, key] of keys.entries()) {
        stored.set(key, await this.#read(files[index] ?? ''));
      }
      const failure = firstFailure(ops, conditions, (key) => stored.get(key)?.v ?? null);
      if (failure) return failure;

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
      for (const { file } of prepared) {
        const temp = await writeTemp(`${file}.tx`, txid);
        await fs.rename(temp, `${file}.tx`);
      }
      const intentTemp = await writeTemp(this.#intentFile(txid), JSON.stringify(intent));
      await fs.rename(intentTemp, this.#intentFile(txid));
      // Committed.
      for (const op of intent.ops) await this.#applyIntentOp(op);
      await fs.rm(this.#intentFile(txid), { force: true });
      for (const { file } of prepared) await this.#dropMarker(file, txid);
      return { ok: true };
    });
  }

  /** Reads the directory (there is no cheaper way on a file system), then cuts the page. */
  async listPage(prefix: string, options: KvPageOptions): Promise<KvPage> {
    const after = assertValidPage(prefix, options);
    return pageOfKeys(await this.list(prefix), options.limit, after);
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

export class FsBlobStore implements BlobStore {
  readonly #root: string;

  constructor(root: string) {
    this.#root = root;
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
   * lock: a blob from an earlier layout is converted here.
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

  /** Writes a new version and makes it current. Call only while holding the key's lock. */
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
    return withLock(this.#pointer(key), async () => {
      const versions = await this.#versions(key);
      const currentId = versions.at(-1);
      const current = currentId ? await this.#readVersion(key, currentId) : null;
      if (options.ifNoneMatch === '*' && current) return null;
      if (options.ifMatch !== undefined && current?.etag !== options.ifMatch) return null;
      return this.#commit(key, versions, body, options);
    });
  }

  async put(key: string, body: string | Uint8Array, options?: BlobPutOptions): Promise<void> {
    await withLock(this.#pointer(key), async () => {
      await this.#commit(key, await this.#versions(key), body, options);
    });
  }

  async get(key: string): Promise<Uint8Array | null> {
    return (await this.read(key))?.body ?? null;
  }

  async delete(key: string): Promise<void> {
    await withLock(this.#pointer(key), async () => {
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
    return parsePointer(raw) ?? withLock(pointer, () => this.#versions(key));
  }

  async read(key: string): Promise<BlobObject | null> {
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
    return (await this.#conditionalCommit(key, body, options)) !== null;
  }

  async writeVersion(
    key: string,
    body: string | Uint8Array,
    options: BlobWriteOptions = {},
  ): Promise<{ versionId: string } | null> {
    const versionId = await this.#conditionalCommit(key, body, options);
    return versionId === null ? null : { versionId };
  }

  async deleteVersion(key: string, versionId: string): Promise<void> {
    assertValidKey(key);
    // An id this store could never have made names no version: nothing to do.
    if (!BLOB_VERSION_ID_PATTERN.test(versionId)) return;
    await withLock(this.#pointer(key), async () => {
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
    return withLock(this.#pointer(key), async () => {
      const versions = await this.#versions(key);
      const currentId = versions.at(-1);
      const current = currentId ? await this.#readVersion(key, currentId) : null;
      if (!current || current.etag !== etag) return false;
      await this.#removeAll(key, versions);
      return true;
    });
  }
}

export function createFsStorage(dataDir: string, now?: () => number): Storage {
  return {
    kv: new FsKeyValueStore(path.join(dataDir, 'kv'), now),
    blobs: new FsBlobStore(path.join(dataDir, 'blobs')),
  };
}

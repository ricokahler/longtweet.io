import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  assertValidKey,
  assertValidPrefix,
  canonicalJson,
  isExpired,
  md5Etag,
  newVersion,
  toBytes,
  type BlobObject,
  type BlobPutOptions,
  type BlobStore,
  type BlobWriteOptions,
  BLOB_VERSION_ID_PATTERN,
  newBlobVersionId,
  type KeyValueStore,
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
    const stored = await this.#read(this.#file(key));
    return stored ? (stored.v as T) : null;
  }

  async set<T>(key: string, value: T, options?: KvSetOptions): Promise<void> {
    const file = this.#file(key);
    await withLock(file, () => this.#replace(file, value, options));
  }

  /** Writes the file atomically. Call only while holding the key's lock. */
  async #replace(file: string, value: unknown, options?: KvSetOptions): Promise<void> {
    const temp = await writeTemp(file, this.#serialize(value, options));
    await fs.rename(temp, file);
  }

  async setIfAbsent<T>(key: string, value: T, options?: KvSetOptions): Promise<boolean> {
    const file = this.#file(key);
    return withLock(file, async () => {
      if (await this.#read(file)) return false;
      await this.#replace(file, value, options);
      return true;
    });
  }

  async getVersioned<T>(key: string): Promise<Versioned<T> | null> {
    const stored = await this.#read(this.#file(key));
    return stored ? { value: stored.v as T, version: stored.ver ?? '' } : null;
  }

  async setIfVersion<T>(
    key: string,
    value: T,
    version: string,
    options?: KvSetOptions,
  ): Promise<boolean> {
    const file = this.#file(key);
    return withLock(file, async () => {
      const current = await this.#read(file);
      if (!current || (current.ver ?? '') !== version) return false;
      await this.#replace(file, value, options);
      return true;
    });
  }

  async take<T>(key: string): Promise<T | null> {
    const file = this.#file(key);
    return withLock(file, async () => {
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
    return withLock(file, async () => {
      const current = await this.#read(file);
      if (!current || canonicalJson(current.v) !== canonicalJson(expected)) return false;
      await this.#replace(file, value, options);
      return true;
    });
  }

  async deleteIfValue<T>(key: string, expected: T): Promise<boolean> {
    const file = this.#file(key);
    return withLock(file, async () => {
      const current = await this.#read(file);
      if (!current || canonicalJson(current.v) !== canonicalJson(expected)) return false;
      await fs.rm(file, { force: true });
      return true;
    });
  }

  async delete(key: string): Promise<void> {
    const file = this.#file(key);
    await withLock(file, () => fs.rm(file, { force: true }));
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
      const stored = await this.#read(path.join(dir, name));
      if (stored) keys.push(prefix + decodeSegment(name.slice(0, -'.json'.length)));
    }
    return keys.sort();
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

  async #readPointer(key: string): Promise<string[]> {
    const raw = await readOrNull(this.#pointer(key));
    if (!raw) return [];
    // Anything but a version list is not ours: most likely a blob written
    // by an older layout of this adapter (raw bytes in the .blob file).
    let versions: unknown;
    try {
      versions = (JSON.parse(raw.toString('utf8')) as Partial<BlobPointer> | null)?.versions;
    } catch {
      versions = undefined;
    }
    if (
      !Array.isArray(versions) ||
      !versions.every((id) => typeof id === 'string' && BLOB_VERSION_ID_PATTERN.test(id))
    ) {
      throw new Error(
        `Unreadable blob pointer for ${key}: is this data directory from an older version? Delete it and start again.`,
      );
    }
    return versions as string[];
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

  /** Writes a new version and makes it current. Call only while holding the key's lock. */
  async #commit(
    key: string,
    versions: string[],
    body: string | Uint8Array,
    options: BlobPutOptions = {},
  ): Promise<string> {
    const bytes = toBytes(body);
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
    await this.#writePointer(key, [...versions, versionId]);
    return versionId;
  }

  /**
   * Removes the key and every file of it, including what an interrupted
   * write left behind (an unreferenced version file, a temp file).
   */
  async #removeAll(key: string, versions: string[]): Promise<void> {
    await this.#writePointer(key, []);
    for (const id of versions) await fs.rm(this.#versionFile(key, id), { force: true });
    const pointer = this.#pointer(key);
    const base = path.basename(pointer, '.blob').replace(/[.^$*+?()[\]{}|\\]/g, '\\$&');
    // Only this key's files can match: "@" never appears in an encoded
    // segment, and every key's own files end in .blob, .v or .lock.
    const leftovers = new RegExp(`^${base}(@[A-Za-z0-9_-]+\\.v|\\.blob)(\\.[0-9a-f]{12}\\.tmp)?$`);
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
      const versions = await this.#readPointer(key);
      const currentId = versions.at(-1);
      const current = currentId ? await this.#readVersion(key, currentId) : null;
      if (options.ifNoneMatch === '*' && current) return null;
      if (options.ifMatch !== undefined && current?.etag !== options.ifMatch) return null;
      return this.#commit(key, versions, body, options);
    });
  }

  async put(key: string, body: string | Uint8Array, options?: BlobPutOptions): Promise<void> {
    await withLock(this.#pointer(key), async () => {
      await this.#commit(key, await this.#readPointer(key), body, options);
    });
  }

  async get(key: string): Promise<Uint8Array | null> {
    return (await this.read(key))?.body ?? null;
  }

  async delete(key: string): Promise<void> {
    await withLock(this.#pointer(key), async () => {
      await this.#removeAll(key, await this.#readPointer(key));
    });
  }

  async read(key: string): Promise<BlobObject | null> {
    // No lock: if a writer removes the version between our two reads, the
    // pointer has already moved on, so read it again.
    for (let attempt = 0; attempt < 5; attempt++) {
      const currentId = (await this.#readPointer(key)).at(-1);
      if (!currentId) return null;
      const object = await this.#readVersion(key, currentId);
      if (object) return object;
    }
    throw new Error(`Could not read a stable version of ${key}`);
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
      const versions = await this.#readPointer(key);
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
      const versions = await this.#readPointer(key);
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

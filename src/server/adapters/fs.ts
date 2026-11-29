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
  type KeyValueStore,
  type KvSetOptions,
  type Storage,
  type Versioned,
} from './types';

// File layout under the data directory:
//   kv/<key>.json        {"v": value, "ver": version, "e": expiresAt?}
//   blobs/<key>.blob     raw bytes
//   blobs/<key>.meta     {"contentType", "cacheControl", "metadata"} beside it
// Each key segment is percent-encoded, and capital letters are written as
// "^" plus the lowercase letter, so case-insensitive file systems (macOS,
// Windows) never merge two post ids that differ only in case.
//
// Conditional writes: put-if-absent uses link(), which fails if the target
// exists; take() uses rename(), which only one caller can win. Compare-and-set
// and the conditional blob operations hold a per-key lock directory (mkdir
// is atomic) while they compare and write. ETags are the quoted MD5 of the
// body, like S3. This adapter is for local development and tests.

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
    const temp = await writeTemp(file, this.#serialize(value, options));
    await fs.rename(temp, file);
  }

  async setIfAbsent<T>(key: string, value: T, options?: KvSetOptions): Promise<boolean> {
    const file = this.#file(key);
    const temp = await writeTemp(file, this.#serialize(value, options));
    try {
      try {
        await fs.link(temp, file);
        return true;
      } catch (error) {
        if (!isErrno(error, 'EEXIST')) throw error;
      }
      // Taken, unless the existing value has expired: then replace it under the lock.
      return await withLock(file, async () => {
        if (await this.#read(file)) return false;
        await fs.rename(temp, file);
        return true;
      });
    } finally {
      await fs.rm(temp, { force: true });
    }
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
      const temp = await writeTemp(file, this.#serialize(value, options));
      await fs.rename(temp, file);
      return true;
    });
  }

  async take<T>(key: string): Promise<T | null> {
    const file = this.#file(key);
    const claimed = `${file}.${randomBytes(6).toString('hex')}.taken`;
    try {
      await fs.rename(file, claimed);
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return null;
      throw error;
    }
    try {
      const stored = await this.#read(claimed);
      return stored ? (stored.v as T) : null;
    } finally {
      await fs.rm(claimed, { force: true });
    }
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
      const temp = await writeTemp(file, this.#serialize(value, options));
      await fs.rename(temp, file);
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
    await fs.rm(this.#file(key), { force: true });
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

interface BlobMeta {
  contentType?: string;
  cacheControl?: string;
  metadata?: Record<string, string>;
}

export class FsBlobStore implements BlobStore {
  readonly #root: string;

  constructor(root: string) {
    this.#root = root;
  }

  #file(key: string): string {
    return keyToPath(this.#root, key, '.blob');
  }

  async #store(
    file: string,
    body: string | Uint8Array,
    options: BlobPutOptions = {},
  ): Promise<void> {
    const meta: BlobMeta = {
      contentType: options.contentType,
      cacheControl: options.cacheControl,
      metadata: options.metadata ?? {},
    };
    const metaTemp = await writeTemp(`${file}.meta`, JSON.stringify(meta));
    await fs.rename(metaTemp, `${file}.meta`);
    const temp = await writeTemp(file, toBytes(body));
    await fs.rename(temp, file);
  }

  async #remove(file: string): Promise<void> {
    await fs.rm(file, { force: true });
    await fs.rm(`${file}.meta`, { force: true });
  }

  async put(key: string, body: string | Uint8Array, options?: BlobPutOptions): Promise<void> {
    const file = this.#file(key);
    await withLock(file, () => this.#store(file, body, options));
  }

  async get(key: string): Promise<Uint8Array | null> {
    const raw = await readOrNull(this.#file(key));
    return raw ? new Uint8Array(raw) : null;
  }

  async delete(key: string): Promise<void> {
    const file = this.#file(key);
    await withLock(file, () => this.#remove(file));
  }

  async read(key: string): Promise<BlobObject | null> {
    const file = this.#file(key);
    const raw = await readOrNull(file);
    if (!raw) return null;
    const body = new Uint8Array(raw);
    const metaRaw = await readOrNull(`${file}.meta`);
    const meta = metaRaw ? (JSON.parse(metaRaw.toString('utf8')) as BlobMeta) : {};
    return {
      body,
      etag: md5Etag(body),
      metadata: meta.metadata ?? {},
      ...(meta.contentType ? { contentType: meta.contentType } : {}),
      ...(meta.cacheControl ? { cacheControl: meta.cacheControl } : {}),
    };
  }

  async write(key: string, body: string | Uint8Array, options: BlobWriteOptions): Promise<boolean> {
    const file = this.#file(key);
    return withLock(file, async () => {
      const current = await readOrNull(file);
      if (options.ifNoneMatch === '*' && current) return false;
      if (options.ifMatch !== undefined) {
        if (!current || md5Etag(new Uint8Array(current)) !== options.ifMatch) return false;
      }
      await this.#store(file, body, options);
      return true;
    });
  }

  putIfAbsent(key: string, body: string | Uint8Array, options?: BlobPutOptions): Promise<boolean> {
    return this.write(key, body, { ...options, ifNoneMatch: '*' });
  }

  async deleteIfMatch(key: string, etag: string): Promise<boolean> {
    const file = this.#file(key);
    return withLock(file, async () => {
      const current = await readOrNull(file);
      if (!current || md5Etag(new Uint8Array(current)) !== etag) return false;
      await this.#remove(file);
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

import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  assertValidKey,
  assertValidPrefix,
  isExpired,
  type BlobStore,
  type KeyValueStore,
  type KvSetOptions,
  type Storage,
} from './types';

// File layout under the data directory:
//   kv/<key>.json     {"v": value, "e": expiresAt?}
//   blobs/<key>.blob  raw bytes
// Each key segment is percent-encoded, and capital letters are written as
// "^" plus the lowercase letter, so case-insensitive file systems (macOS,
// Windows) never merge two post ids that differ only in case.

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

async function writeAtomic(file: string, data: string | Uint8Array): Promise<string> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  await fs.writeFile(temp, data);
  return temp;
}

interface StoredValue {
  v: unknown;
  e?: number;
}

export class FsKeyValueStore implements KeyValueStore {
  readonly #root: string;
  readonly #now: () => number;

  constructor(root: string, now: () => number = Date.now) {
    this.#root = root;
    this.#now = now;
  }

  async #read(file: string): Promise<StoredValue | null> {
    try {
      const stored = JSON.parse(await fs.readFile(file, 'utf8')) as StoredValue;
      if (isExpired(stored.e, this.#now())) return null;
      return stored;
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return null;
      throw error;
    }
  }

  #serialize(value: unknown, options?: KvSetOptions): string {
    const stored: StoredValue = { v: value };
    if (options?.expiresAt !== undefined) stored.e = options.expiresAt;
    return JSON.stringify(stored);
  }

  async get<T>(key: string): Promise<T | null> {
    const stored = await this.#read(keyToPath(this.#root, key, '.json'));
    return stored ? (stored.v as T) : null;
  }

  async set<T>(key: string, value: T, options?: KvSetOptions): Promise<void> {
    const file = keyToPath(this.#root, key, '.json');
    const temp = await writeAtomic(file, this.#serialize(value, options));
    await fs.rename(temp, file);
  }

  async setIfAbsent<T>(key: string, value: T, options?: KvSetOptions): Promise<boolean> {
    const file = keyToPath(this.#root, key, '.json');
    const temp = await writeAtomic(file, this.#serialize(value, options));
    try {
      // link() fails if the target exists, which makes this an atomic create.
      await fs.link(temp, file);
      return true;
    } catch (error) {
      if (!isErrno(error, 'EEXIST')) throw error;
      if (await this.#read(file)) return false;
      // The existing value has expired, so it counts as absent.
      await fs.rename(temp, file);
      return true;
    } finally {
      await fs.rm(temp, { force: true });
    }
  }

  async delete(key: string): Promise<void> {
    await fs.rm(keyToPath(this.#root, key, '.json'), { force: true });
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

export class FsBlobStore implements BlobStore {
  readonly #root: string;

  constructor(root: string) {
    this.#root = root;
  }

  async put(key: string, body: string | Uint8Array): Promise<void> {
    const file = keyToPath(this.#root, key, '.blob');
    const temp = await writeAtomic(file, body);
    await fs.rename(temp, file);
  }

  async get(key: string): Promise<Uint8Array | null> {
    try {
      return new Uint8Array(await fs.readFile(keyToPath(this.#root, key, '.blob')));
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return null;
      throw error;
    }
  }

  async delete(key: string): Promise<void> {
    await fs.rm(keyToPath(this.#root, key, '.blob'), { force: true });
  }
}

export function createFsStorage(dataDir: string, now?: () => number): Storage {
  return {
    kv: new FsKeyValueStore(path.join(dataDir, 'kv'), now),
    blobs: new FsBlobStore(path.join(dataDir, 'blobs')),
  };
}

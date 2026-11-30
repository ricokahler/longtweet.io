import { createHash, randomBytes } from 'node:crypto';

/**
 * Snapshot layout. A snapshot is a folder (local, or a prefix in an S3
 * bucket) holding every object of the legacy bucket exactly as stored:
 *
 *   manifest.json            written once every object is verified
 *   complete.json            written last: the manifest's sha256; a snapshot
 *                            without it (or not matching) is incomplete
 *   pages/<id>.html.gz       a post stored gzipped (most of them)
 *   pages/<id>.html          a post stored as plain HTML (some old ones)
 *   pages/<name>[.gz]        anything else, with '.' and '~' percent-encoded
 *                            (main.css is pages/main%2Ecss.gz)
 *
 * The bytes are never re-encoded. Readers use the manifest's `file` field
 * and the gzip magic bytes, never the file name, to find and decode a body.
 */

export const MANIFEST_FILE = 'manifest.json';
export const COMPLETE_FILE = 'complete.json';
export const PAGES_DIR = 'pages';
export const SNAPSHOT_FORMAT = 'longtweet-legacy-snapshot/1';

export interface SnapshotSourceInfo {
  type: 's3';
  bucket: string;
  /** Prefix that was listed; stripped from keys. '' for the bucket root. */
  prefix: string;
  region?: string;
}

export interface SnapshotEntry {
  /** The object key without the listed prefix: the legacy URL path for posts. */
  key: string;
  /** Path of the stored bytes, relative to the snapshot root. */
  file: string;
  /** Byte count reported by ListObjectsV2 and verified on download. */
  size: number;
  etag?: string;
  /** True when the ETag is a plain MD5 and it matched the downloaded bytes. */
  etagMatchesMd5?: boolean;
  sha256: string;
  lastModified?: string;
  contentType?: string;
  contentEncoding?: string;
  gzip: boolean;
  /** Set when the object changed between listing and download. */
  changedDuringSnapshot?: boolean;
}

export interface SnapshotManifest {
  format: typeof SNAPSHOT_FORMAT;
  source: SnapshotSourceInfo;
  takenAt: string;
  completedAt: string;
  objectCount: number;
  totalBytes: number;
  keys: SnapshotEntry[];
}

/**
 * Maps an object key to a file name, injectively. The key is percent-encoded
 * with every '.' and '~' encoded too, so the encoded key never contains
 * either; the first '.' or '~' in a file name is where the suffix starts,
 * and two different keys can never share a name. The suffix is only a hint
 * ('.html' for post-like keys, '.gz' when the stored bytes are gzip); the
 * manifest's `file` field is what readers use.
 *
 * Keys that differ only by letter case would share a file on case-insensitive
 * disks (macOS, Windows); those get '~' and a hash of the key. Pass the set
 * from `caseCollisions` so names never depend on download order.
 */
export function fileNameForKey(
  key: string,
  gzip: boolean,
  collisions?: ReadonlySet<string>,
): string {
  let base = encodeKey(key);
  if (collisions?.has(key)) base = `${base}~${keyHash(key)}`;
  const postLike = !key.includes('.') && !key.includes('/');
  return `${PAGES_DIR}/${base}${postLike ? '.html' : ''}${gzip ? '.gz' : ''}`;
}

function encodeKey(key: string): string {
  if (key === '') throw new Error('empty object key');
  return encodeURIComponent(key).replace(
    /[!'()*~.]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/** Keys that share a file name with another key once letter case is ignored. */
export function caseCollisions(keys: readonly string[]): Set<string> {
  const groups = new Map<string, string[]>();
  for (const key of keys) {
    const folded = encodeKey(key).toLowerCase();
    groups.set(folded, [...(groups.get(folded) ?? []), key]);
  }
  const out = new Set<string>();
  for (const group of groups.values()) if (group.length > 1) for (const k of group) out.add(k);
  return out;
}

function keyHash(key: string): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 16);
}

/**
 * Throws when two entries share a key, or two files would be the same file
 * on a case-insensitive disk. Checked before a manifest is written and
 * whenever one is read.
 */
export function assertUniqueEntries(entries: readonly { key: string; file: string }[]): void {
  const keys = new Set<string>();
  const files = new Map<string, string>();
  for (const e of entries) {
    if (keys.has(e.key)) throw new Error(`duplicate key in snapshot: ${JSON.stringify(e.key)}`);
    keys.add(e.key);
    const folded = e.file.toLowerCase();
    const other = files.get(folded);
    if (other !== undefined) {
      throw new Error(
        `keys ${JSON.stringify(other)} and ${JSON.stringify(e.key)} map to the same file ${e.file}`,
      );
    }
    files.set(folded, e.key);
  }
}

/** Compact, path-safe form of an ISO timestamp (seconds only). */
export function compactTime(iso: string): string {
  return iso.replace(/\.\d+Z$/, 'Z').replace(/:/g, '-');
}

/**
 * A snapshot's folder name: when it was taken plus a random suffix, so two
 * exports started in the same second never share a folder or S3 prefix.
 */
export function newSnapshotId(takenAt: string): string {
  return `${compactTime(takenAt)}-${randomBytes(4).toString('hex')}`;
}

export function validateManifest(value: unknown): SnapshotManifest {
  const m = value as Partial<SnapshotManifest>;
  const problems: string[] = [];
  if (!m || typeof m !== 'object') throw new Error('manifest.json is not an object');
  if (m.format !== SNAPSHOT_FORMAT)
    problems.push(`format is ${String(m.format)}, expected ${SNAPSHOT_FORMAT}`);
  if (!Array.isArray(m.keys)) problems.push('keys is not a list');
  if (typeof m.objectCount !== 'number') problems.push('objectCount is missing');
  if (typeof m.takenAt !== 'string') problems.push('takenAt is missing');
  if (problems.length) throw new Error(`manifest.json is invalid: ${problems.join('; ')}`);
  for (const entry of m.keys ?? []) {
    if (typeof entry.key !== 'string' || typeof entry.file !== 'string') {
      throw new Error('manifest.json has an entry without key or file');
    }
    if (
      entry.file.includes('..') ||
      entry.file.startsWith('/') ||
      !entry.file.startsWith(`${PAGES_DIR}/`)
    ) {
      throw new Error(`manifest.json entry for ${JSON.stringify(entry.key)} points outside pages/`);
    }
  }
  assertUniqueEntries(m.keys ?? []);
  return m as SnapshotManifest;
}

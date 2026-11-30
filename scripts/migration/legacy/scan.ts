import { mapPool, sha256 } from '../util/common';
import type { SnapshotEntry, SnapshotManifest } from '../snapshot/layout';
import type { SnapshotReader } from '../snapshot/store';
import { classifyObject, type ClassifiedObject, type LegacyPost } from './parse';

export interface UnreadableObject {
  key: string;
  file: string;
  reason: string;
}

export interface ScanResult {
  manifest: SnapshotManifest;
  manifestHash: string;
  /**
   * One per readable manifest entry, in manifest order. With `keepPosts`
   * false the parsed post bodies are dropped (only `onPost` sees them), so a
   * scan holds no article HTML in memory.
   */
  objects: ClassifiedObject[];
  /** Manifest entries whose file is missing or whose bytes do not match the manifest. */
  unreadable: UnreadableObject[];
}

export type ReadResult = { object: ClassifiedObject } | { unreadable: UnreadableObject };

/** Reads one manifest entry, checks it against the manifest, and classifies it. */
export async function readEntry(reader: SnapshotReader, entry: SnapshotEntry): Promise<ReadResult> {
  const bytes = await reader.readObject(entry);
  const bad = (reason: string) => ({ unreadable: { key: entry.key, file: entry.file, reason } });
  if (!bytes) return bad('file missing from snapshot');
  if (bytes.length !== entry.size) {
    return bad(`file has ${bytes.length} bytes, manifest says ${entry.size}`);
  }
  if (sha256(bytes) !== entry.sha256) return bad('file bytes do not match the manifest sha256');
  return {
    object: classifyObject({
      key: entry.key,
      bytes,
      lastModified: entry.lastModified,
      contentType: entry.contentType,
    }),
  };
}

export interface ScanOptions {
  concurrency?: number;
  keepPosts?: boolean;
  onPost?: (post: LegacyPost, entry: SnapshotEntry) => void;
}

/** Reads and classifies every object a snapshot manifest lists. */
export async function scanSnapshot(
  reader: SnapshotReader,
  opts: ScanOptions = {},
): Promise<ScanResult> {
  const verified = await reader.readVerifiedManifest?.();
  const manifest = verified?.manifest ?? await reader.readManifest();
  const manifestHash = verified?.hash ?? sha256(JSON.stringify(manifest));
  const keepPosts = opts.keepPosts ?? true;
  const results = await mapPool(manifest.keys, opts.concurrency ?? 16, async (entry) => {
    const r = await readEntry(reader, entry);
    if ('object' in r && r.object.post) {
      opts.onPost?.(r.object.post, entry);
      if (!keepPosts) {
        const o = r.object;
        const compact: ClassifiedObject = { key: o.key, kind: o.kind, size: o.size, warnings: o.warnings };
        if (o.reason !== undefined) compact.reason = o.reason;
        return { object: compact };
      }
    }
    return r;
  });
  const objects: ClassifiedObject[] = [];
  const unreadable: UnreadableObject[] = [];
  for (const r of results) {
    if ('object' in r) objects.push(r.object);
    else unreadable.push(r.unreadable);
  }
  return { manifest, manifestHash, objects, unreadable };
}

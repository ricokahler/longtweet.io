// Builds a snapshot of a made-up legacy bucket: the synthetic posts, Rico's
// real sample pages and stand-in site files. Tests call it to get a fresh
// copy; the output is byte for byte reproducible.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { LocalSnapshot, publishSnapshot } from '../../snapshot/store';
import {
  SNAPSHOT_FORMAT,
  caseCollisions,
  fileNameForKey,
  type SnapshotEntry,
} from '../../snapshot/layout';
import { isGzip, md5, sha256 } from '../../util/common';
import { gzipStable, legacyPostHtml } from './legacy-template';
import { REAL_FILE, REAL_PAGES, SITE_FILES, SYNTHETIC_POSTS } from './synthetic-posts';

const here = path.dirname(fileURLToPath(import.meta.url));

/** The bytes S3 stores for one of Rico's real pages. */
export function realStoredBytes(key: (typeof REAL_PAGES)[number]['key']): Buffer {
  const page = REAL_PAGES.find((p) => p.key === key);
  if (!page) throw new Error(`no real page ${key}`);
  const file = readFileSync(path.join(here, 'real', REAL_FILE));
  return page.storedGzip ? file : gunzipSync(file);
}

export interface FixtureObject {
  key: string;
  bytes: Buffer;
  lastModified: string;
  contentType: string;
  contentEncoding?: string;
}

export function legacyBucketObjects(): FixtureObject[] {
  const objects: FixtureObject[] = [];
  for (const post of SYNTHETIC_POSTS) {
    const html = legacyPostHtml(post);
    objects.push({
      key: post.id,
      bytes: post.plain ? Buffer.from(html, 'utf8') : gzipStable(html),
      lastModified: new Date(Date.parse(post.createdDate) + 2000).toISOString(),
      contentType: 'text/html',
      ...(post.plain ? {} : { contentEncoding: 'gzip' }),
    });
  }
  for (const real of REAL_PAGES) {
    objects.push({
      key: real.key,
      bytes: realStoredBytes(real.key),
      lastModified: real.lastModified,
      contentType: 'text/html',
      ...(real.storedGzip ? { contentEncoding: 'gzip' } : {}),
    });
  }
  for (const site of SITE_FILES) {
    const raw = typeof site.body === 'string' ? Buffer.from(site.body, 'utf8') : site.body;
    objects.push({
      key: site.key,
      bytes: site.gzip ? gzipStable(raw) : raw,
      lastModified: '2020-07-14T00:00:00.000Z',
      contentType: site.contentType,
      ...(site.gzip ? { contentEncoding: 'gzip' } : {}),
    });
  }
  return objects.sort((a, b) => (a.key < b.key ? -1 : 1));
}

/** Writes the fixture bucket as a snapshot folder at `dir`. */
export async function writeLegacyBucket(
  dir: string,
  objects = legacyBucketObjects(),
): Promise<void> {
  const snap = new LocalSnapshot(dir);
  const collisions = caseCollisions(objects.map((o) => o.key));
  const keys: SnapshotEntry[] = [];
  for (const o of objects) {
    const gzip = isGzip(o.bytes);
    const file = fileNameForKey(o.key, gzip, collisions);
    await snap.writeObject(file, o.bytes);
    keys.push({
      key: o.key,
      file,
      size: o.bytes.length,
      etag: `"${md5(o.bytes)}"`,
      etagMatchesMd5: true,
      sha256: sha256(o.bytes),
      lastModified: o.lastModified,
      contentType: o.contentType,
      ...(o.contentEncoding ? { contentEncoding: o.contentEncoding } : {}),
      gzip,
    });
  }
  await publishSnapshot(snap, {
    format: SNAPSHOT_FORMAT,
    source: { type: 's3', bucket: 'legacy-fixture-bucket', prefix: '' },
    takenAt: '2026-11-01T00:00:00.000Z',
    completedAt: '2026-11-01T00:05:00.000Z',
    objectCount: keys.length,
    totalBytes: keys.reduce((s, k) => s + k.size, 0),
    keys,
  });
}

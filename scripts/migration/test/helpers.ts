import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll } from 'vitest';
import { LocalSnapshot, publishSnapshot } from '../snapshot/store';
import { caseCollisions, fileNameForKey, type SnapshotEntry } from '../snapshot/layout';
import { isGzip, md5, sha256 } from '../util/common';
import { writeLegacyBucket } from './fixtures/generate';

const made: string[] = [];
afterAll(async () => {
  await Promise.all(made.map((dir) => rm(dir, { recursive: true, force: true })));
});

/** A temp folder, removed after the test file. */
export async function tempDir(label = 'lt'): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), `${label}-`));
  made.push(dir);
  return dir;
}

/** A fresh snapshot of the fixture bucket in a temp folder. */
export async function legacyBucketSnapshot(): Promise<string> {
  const dir = path.join(await tempDir('snapshot'), 'snap');
  await writeLegacyBucket(dir);
  return dir;
}

/** Adds objects to a snapshot folder and its manifest. */
export async function addObjects(
  dir: string,
  objects: { key: string; bytes: Buffer; lastModified?: string }[],
): Promise<void> {
  const snap = new LocalSnapshot(dir);
  const manifest = await snap.readManifest();
  const collisions = caseCollisions([
    ...manifest.keys.map((k) => k.key),
    ...objects.map((o) => o.key),
  ]);
  for (const o of objects) {
    const gzip = isGzip(o.bytes);
    const file = fileNameForKey(o.key, gzip, collisions);
    await snap.writeObject(file, o.bytes);
    const entry: SnapshotEntry = {
      key: o.key,
      file,
      size: o.bytes.length,
      etag: `"${md5(o.bytes)}"`,
      sha256: sha256(o.bytes),
      lastModified: o.lastModified ?? '2020-07-20T00:00:00.000Z',
      contentType: 'text/html',
      gzip,
    };
    manifest.keys.push(entry);
  }
  manifest.objectCount = manifest.keys.length;
  await publishSnapshot(snap, manifest);
}

import { sha256 } from '../util/common';
import type { JournalEntry } from './journal';
import { readForSettlement } from './s3-deadline';
import {
  blobRunId,
  isAddressableVersion,
  type BlobVersionInfo,
  type MigrationStore,
  type StoredBlob,
} from './store';

export function isRunBlob(blob: StoredBlob | null, runId: string, hash: string): boolean {
  return blob !== null && blobRunId(blob) === runId && sha256(blob.body) === hash;
}

export function attemptOf(version: BlobVersionInfo, entry: Pick<JournalEntry, 'writeId'>) {
  return version.attemptId ?? (version.writeId === entry.writeId ? 'legacy' : undefined);
}

type BlobIntent = Pick<JournalEntry, 'key' | 'previous' | 'sha256'>;

/** Check the exact predecessor and every version above it, newest first. */
export async function checkBlobHistory(
  target: MigrationStore,
  intent: BlobIntent,
  runId: string,
  listed: readonly BlobVersionInfo[],
): Promise<
  | { status: 'confirmed'; versions: BlobVersionInfo[] }
  | { status: 'changed' }
  | { status: 'missing-predecessor' }
  | { status: 'unaddressable' }
> {
  const { key, previous, sha256: hash } = intent;
  const base = previous
    ? listed.findIndex((v) => v.versionId === previous.versionId)
    : listed.length;
  if (base < 0) return { status: 'missing-predecessor' };
  const above = listed.slice(0, base);
  if (above.some((version) => !isAddressableVersion(version.versionId)))
    return { status: 'unaddressable' };
  let changed = Boolean(listed[0] && !listed[0].current);
  for (const version of above) {
    if (blobRunId(version) !== runId) {
      changed = true;
      continue;
    }
    const blob = await readForSettlement(key, (signal) =>
      target.blobGet(key, version.versionId, signal),
    );
    if (blob?.versionId !== version.versionId || !isRunBlob(blob, runId, hash)) changed = true;
  }
  return changed ? { status: 'changed' } : { status: 'confirmed', versions: above };
}

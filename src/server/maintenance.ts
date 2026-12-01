import type { KeyValueStore } from './adapters/types';

// The persistent maintenance flag and worker lock are stored in KV.
// While either is present, the API's write routes answer 503 with
// Retry-After and the deletion sweeper stands down. Reading, signing in
// and exporting stay open.
//
// Clocks. The migration stores the key with an expiry of its last heartbeat
// plus its lease plus MIGRATION_LOCK_SKEW_MS, and stops itself once half its
// lease has passed without a heartbeat. The lease margin covers clock skew.
// Only the maintenance CLI lifts the persistent flag, after settlement.

export const MIGRATION_LOCK_KEY = 'locks/migration';
/** Persists across operator sessions and worker lease expiry. */
export const MIGRATION_MAINTENANCE_KEY = 'locks/migration-maintenance';

/** The last fencing token handed out; each lock takes one more (see scripts/migration/load/lock.ts). */
export const MIGRATION_LOCK_TOKEN_KEY = 'locks/migration-token';

/** How far apart two clocks may be: added to the lock's stored expiry. */
export const MIGRATION_LOCK_SKEW_MS = 2 * 60_000;

/** How long one instance trusts its last look at the lock. */
export const MIGRATION_LOCK_CACHE_MS = 5_000;

/** What the write routes put in Retry-After while the lock is held. */
export const MIGRATION_RETRY_AFTER_SECONDS = 60;

/** Never changes while held (a heartbeat only extends the key's expiry). */
export interface MigrationLockRecord {
  /** Fencing token: higher than every lock taken before this one. */
  token: number;
  runId: string;
  owner: string;
  takenAt: string;
  /** The holder's lease; its heartbeat renews it. */
  leaseMs: number;
}

export async function isMigrationGated(kv: Pick<KeyValueStore, 'get'>): Promise<boolean> {
  return (
    (await kv.get<MigrationLockRecord>(MIGRATION_LOCK_KEY)) !== null ||
    (await kv.get(MIGRATION_MAINTENANCE_KEY)) !== null
  );
}

/**
 * Returns a check for "is a migration running?", looked up at most once
 * every MIGRATION_LOCK_CACHE_MS per instance. The migration waits longer
 * than that after taking the lock before its first write.
 */
export function createMigrationGate(
  kv: Pick<KeyValueStore, 'get'>,
  now: () => number = Date.now,
): () => Promise<boolean> {
  let cached: { locked: boolean; at: number } | null = null;
  return async () => {
    const at = now();
    if (cached && at - cached.at < MIGRATION_LOCK_CACHE_MS) return cached.locked;
    const locked = await isMigrationGated(kv);
    cached = { locked, at };
    return locked;
  };
}

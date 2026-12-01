// The migration lock. A run (or a rollback) holds KV key locks/migration
// from before its first write until it ends. While the key exists, the app's
// write routes (publish, delete a post, delete an account, the deletion
// sweeper) answer 503 or stand down, so the app and the migration never
// write the same post at the same time. See src/server/maintenance.ts.
//
// The lock is a fencing token. Each lock takes the next number from
// locks/migration-token, in the same transaction that creates the lock, so
// tokens only ever go up. Every KV write of the run is fenced on the lock
// holding exactly this run's value (store.ts), so once a successor holds the
// lock, nothing the old run sends can land in the KV, however long it was
// paused. It rereads the fence and checks the lease before each blob
// mutation. Each post ends with a fenced commit (load.ts).
//
// Lease. The key's stored expiry is the last heartbeat plus the lease plus
// MIGRATION_LOCK_SKEW_MS, so the app and any successor, judging by their own
// clocks, see it held at least until the lease is over here. The runner
// itself stops once half the lease has passed since its last successful
// heartbeat, on its monotonic clock (and on the wall clock, whichever has
// moved more: the monotonic clock stands still while the machine sleeps).
// If the run dies, the lock expires on its own.

import {
  MIGRATION_LOCK_CACHE_MS,
  MIGRATION_LOCK_KEY,
  MIGRATION_LOCK_SKEW_MS,
  MIGRATION_LOCK_TOKEN_KEY,
  type MigrationLockRecord,
} from '../../../src/server/maintenance';
import { canonicalJson, type Logger } from '../util/common';
import { LockLost, StopRun } from './journal';
import type { KvTransactResult } from '../../../src/server/adapters/types';
import type { Fence, MigrationStore } from './store';

/** How long the lock is good for after a heartbeat. */
export const LOCK_LEASE_MS = 10 * 60_000;
export const LOCK_HEARTBEAT_MS = 60_000;
/** The API's Lambda timeout (infra/lib/longtweet-stack.ts): a write in flight ends within it. */
const API_TIMEOUT_MS = 15_000;
/**
 * After taking the lock, wait until every app instance has seen it (they
 * cache their last look) and any write already in flight has finished.
 */
export const LOCK_SETTLE_MS = MIGRATION_LOCK_CACHE_MS + API_TIMEOUT_MS + 5_000;

/** A local folder is never written by the dev server during a run (see store.ts): one cache window is enough. */
export function settleMsFor(kind: 'memory' | 'folder' | 'aws'): number {
  return kind === 'aws' ? LOCK_SETTLE_MS : MIGRATION_LOCK_CACHE_MS + 1_000;
}

export interface LockOptions {
  runId: string;
  owner: string;
  /** Wall clock, epoch ms. */
  now?: () => number;
  /** Monotonic clock, ms (performance.now). */
  monotonic?: () => number;
  leaseMs?: number;
  heartbeatMs?: number;
  /** Wait after acquiring; 0 in tests. */
  settleMs?: number;
  sleep?: (ms: number) => Promise<void>;
  log?: Logger;
}

/** What a run checks before, and fences, every write. */
export interface RunLock {
  /** Throws StopRun when the lock is lost or the run must stop itself. */
  assertHeld(): void;
  /** The condition every KV write of the run carries. */
  readonly fence: Fence;
  /** Reads the lock back; throws LockLost unless it is still exactly ours. */
  verify(): Promise<void>;
}

export class LockHeldError extends Error {}

interface Beat {
  mono: number;
  wall: number;
}

export class MigrationLock implements RunLock {
  readonly #store: MigrationStore;
  readonly #value: MigrationLockRecord;
  readonly #now: () => number;
  readonly #mono: () => number;
  readonly #leaseMs: number;
  #beat: Beat;
  #timer: NodeJS.Timeout | undefined;
  #refreshing: Promise<void> = Promise.resolve();
  #lost: LockLost | null = null;
  #released = false;

  private constructor(
    store: MigrationStore,
    value: MigrationLockRecord,
    beat: Beat,
    now: () => number,
    mono: () => number,
  ) {
    this.#store = store;
    this.#value = value;
    this.#beat = beat;
    this.#now = now;
    this.#mono = mono;
    this.#leaseMs = value.leaseMs;
  }

  get token(): number {
    return this.#value.token;
  }

  get fence(): Fence {
    return { key: MIGRATION_LOCK_KEY, equals: this.#value };
  }

  /** Takes the lock with the next token, or throws LockHeldError when someone else has it. */
  static async acquire(store: MigrationStore, opts: LockOptions): Promise<MigrationLock> {
    const now = opts.now ?? Date.now;
    const mono = opts.monotonic ?? (() => performance.now());
    const leaseMs = opts.leaseMs ?? LOCK_LEASE_MS;
    let lock: MigrationLock | null = null;
    for (let attempt = 0; attempt < 5 && !lock; attempt++) {
      const counter = (await store.kvGet(MIGRATION_LOCK_TOKEN_KEY)) as { token?: unknown } | null;
      const last = typeof counter?.token === 'number' ? counter.token : 0;
      const value: MigrationLockRecord = {
        token: last + 1,
        runId: opts.runId,
        owner: opts.owner,
        takenAt: new Date(now()).toISOString(),
        leaseMs,
      };
      const beat: Beat = { mono: mono(), wall: now() };
      let result: KvTransactResult;
      try {
        result = await store.kvTransact([
          {
            put: MIGRATION_LOCK_KEY,
            value,
            ifAbsent: true,
            expiresAt: beat.wall + leaseMs + MIGRATION_LOCK_SKEW_MS,
          },
          counter === null
            ? { put: MIGRATION_LOCK_TOKEN_KEY, value: { token: value.token }, ifAbsent: true }
            : { put: MIGRATION_LOCK_TOKEN_KEY, value: { token: value.token }, ifValue: counter },
        ]);
      } catch (err) {
        // The outcome is unknown: the next read shows all of the transaction
        // or none of it. The lock is ours only if it holds exactly our value.
        const stored = await store.kvGet(MIGRATION_LOCK_KEY);
        if (stored === null || canonicalJson(stored) !== canonicalJson(value)) throw err;
        result = { ok: true };
      }
      if (result.ok) lock = new MigrationLock(store, value, beat, now, mono);
      else if (result.index === 0) throw await heldError(store);
      // Otherwise another lock took the next token meanwhile: read it again.
    }
    if (!lock) throw await heldError(store);
    const taken = lock;
    taken.#timer = setInterval(() => {
      taken.#refreshing = taken.#refreshing.then(() => taken.refresh()).catch(() => undefined);
    }, opts.heartbeatMs ?? LOCK_HEARTBEAT_MS);
    taken.#timer.unref();
    const settleMs = opts.settleMs ?? LOCK_SETTLE_MS;
    if (settleMs > 0) {
      opts.log?.(
        `Lock ${taken.token} taken. Waiting ${Math.round(settleMs / 1000)} s for the app to see it and finish writes in flight`,
      );
      await (opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms))))(settleMs);
    }
    return taken;
  }

  /**
   * The heartbeat: rewrites the same value with a later expiry, only while
   * the key still holds it. The value never changes, so a fenced write in
   * flight at the same moment still matches.
   *
   * It can never revive a run that went past half its lease: that is
   * checked before the heartbeat is sent and again when its answer comes
   * back, both against the last heartbeat that was accepted. Once past, the
   * run is dead for good and every later check, write and delete refuses.
   */
  async refresh(): Promise<void> {
    if (this.#released || this.#dead()) return;
    const sent: Beat = { mono: this.#mono(), wall: this.#now() };
    try {
      const expiresAt = sent.wall + this.#leaseMs + MIGRATION_LOCK_SKEW_MS;
      const renewed = await this.#store.kvReplace(MIGRATION_LOCK_KEY, this.#value, this.#value, {
        expiresAt,
      });
      if (this.#dead()) return;
      if (renewed) this.#beat = sent;
      else
        this.#lost = new LockLost('the migration lock was lost (expired or taken over); stopping');
    } catch {
      // A failed heartbeat is retried at the next tick; the run stops itself
      // once half the lease has passed without one.
    }
  }

  /** True once the lock is lost; marks it lost for good when half the lease has passed since the last heartbeat. */
  #dead(): boolean {
    if (this.#lost) return true;
    const since = Math.max(this.#mono() - this.#beat.mono, this.#now() - this.#beat.wall);
    if (since > this.#leaseMs / 2) {
      this.#lost = new LockLost(
        `no successful heartbeat for ${Math.round(since / 1000)} s, more than half the ${Math.round(this.#leaseMs / 1000)} s lease; stopping before the lock can expire`,
      );
      return true;
    }
    return false;
  }

  /** The lease check: called immediately before every write and delete. */
  assertHeld(): void {
    if (this.#dead() && this.#lost) throw this.#lost;
    if (this.#released) throw new StopRun('the migration lock was already released; stopping');
  }

  /**
   * The fenced lock read back, then the local lease checked again: the read
   * can take long, and its answer says nothing about the lease after it.
   * Returns synchronously after that last check, so a caller's S3 request
   * follows it with no await in between.
   */
  async verify(): Promise<void> {
    this.assertHeld();
    const stored = await this.#store.kvGet(MIGRATION_LOCK_KEY);
    if (stored === null || canonicalJson(stored) !== canonicalJson(this.#value)) {
      this.#lost = new LockLost(
        `${MIGRATION_LOCK_KEY} no longer holds this run's lock (it expired or a successor took it); stopping`,
      );
      throw this.#lost;
    }
    this.assertHeld();
  }

  /** Releases the lock if it is still ours. */
  async release(): Promise<void> {
    if (this.#released) return;
    this.#released = true;
    if (this.#timer) clearInterval(this.#timer);
    await this.#refreshing;
    await this.#store.kvDeleteIf(MIGRATION_LOCK_KEY, this.#value);
  }
}

async function heldError(store: MigrationStore): Promise<LockHeldError> {
  const holder = (await store.kvGet(MIGRATION_LOCK_KEY)) as Partial<MigrationLockRecord> | null;
  const leaseMin = Math.round(
    ((holder?.leaseMs ?? LOCK_LEASE_MS) + MIGRATION_LOCK_SKEW_MS) / 60_000,
  );
  return new LockHeldError(
    `the migration lock is held by ${holder?.owner ?? 'someone'} (${holder?.runId ?? 'unknown run'}, token ${String(holder?.token ?? '?')}) since ${holder?.takenAt ?? 'unknown'}. Wait for it to finish; if that run died, the lock expires on its own ${leaseMin} minutes after its last heartbeat.`,
  );
}

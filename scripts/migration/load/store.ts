// The storage the migration writes through. Every write is conditional:
// create only if absent, replace or delete only if the key still holds
// exactly what was read (the KV value, or the blob's ETag). Each write also
// carries a write id, so the migration can tell its own writes from anyone
// else's: KV values get a `_migration: { runId, writeId }` field, blobs a
// `lt-write-id` metadata entry. Blob writes return the version they created,
// and blobs are only ever removed by version.
//
// Fencing. A KV write can carry a fence: the key locks/migration must still
// hold exactly this run's lock (its token included). The write and that
// check are one transaction (DynamoDB TransactWriteItems with a
// ConditionCheck; the memory and fs adapters do the same in process), so a
// run that lost its lock, however long it was paused, cannot write the KV.
// Blobs cannot be fenced: load.ts checks the lease immediately before every
// PUT and DELETE, and commits each post with a fenced KV write after its
// blobs. See "Residual risk" in docs/migration.md.

import { randomUUID } from 'node:crypto';
import { mkdir, open, readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { GetBucketVersioningCommand, paginateListObjectsV2, S3Client } from '@aws-sdk/client-s3';
import { createFsStorage, DynamoKeyValueStore, S3BlobStore } from '../../../src/server/adapters';
import { fsRecoveryPending } from '../../../src/server/adapters/fs';
import type {
  BlobStore,
  BlobWriteOptions as AdapterWriteOptions,
  KvCondition,
  KvTransactOp,
  KvTransactResult,
  Storage,
} from '../../../src/server/adapters/types';
import { POSTS_PREFIX } from '../../../src/shared/constants';
import { claimServerPid, DataDirInUseError } from '../../../src/server/server-pid';
import { canonicalJson, sha256 } from '../util/common';
import { LockLost } from './journal';

export const WRITE_ID_METADATA = 'lt-write-id';
export const RUN_ID_METADATA = 'lt-run-id';
export const ATTEMPT_ID_METADATA = 'lt-put-attempt';
export const MARKER_FIELD = '_migration';

export interface WriteMarker {
  runId: string;
  writeId: string;
}

export interface StoredBlob {
  body: Uint8Array;
  etag: string;
  writeId: string | null;
  runId?: string;
  attemptId?: string;
  /** The current version's id. */
  versionId: string;
}

export interface BlobVersion {
  versionId: string;
}

/** One stored version of a blob, newest first in a listing. */
export interface BlobVersionInfo {
  versionId: string;
  /** True for the version a plain read returns. */
  current: boolean;
  writeId: string | null;
  runId?: string;
  attemptId?: string;
}

/** A key that must hold exactly this value for a write to happen (the run's lock). */
export interface Fence {
  key: string;
  equals: unknown;
}

export interface KvWriteOptions {
  /** Epoch milliseconds; the key behaves as deleted from then on. */
  expiresAt?: number;
  /**
   * Write only while `fence.key` holds `fence.equals`, checked atomically
   * with the write. When it does not, nothing is written and LockLost is thrown.
   */
  fence?: Fence;
}

/** S3's version id for an object written while versioning was off: not one version, cannot be undone. */
export const NULL_VERSION_ID = 'null';

/** True for a version id that names exactly one version (not missing, not "null"). */
export function isAddressableVersion(versionId: string | undefined | null): boolean {
  return typeof versionId === 'string' && versionId !== '' && versionId !== NULL_VERSION_ID;
}

export interface BlobWriteOptions extends Omit<
  AdapterWriteOptions,
  'metadata' | 'ifMatch' | 'ifNoneMatch'
> {
  writeId?: string;
  runId?: string;
  attemptId?: string;
}

export interface MigrationStore {
  readonly kind: 'memory' | 'folder' | 'aws';
  kvGet(key: string): Promise<unknown>;
  kvList(prefix: string): Promise<string[]>;
  postPageCount(): Promise<number>;
  /**
   * Checks, before anything is written, that the target can be migrated
   * into and rolled back exactly. Throws PreflightError when it cannot.
   */
  preflight(): Promise<void>;
  /** Writes only if the key is absent. */
  kvCreate(key: string, value: unknown, options?: KvWriteOptions): Promise<boolean>;
  /** Writes only if the key holds exactly `expected` (as kvGet returned it). */
  kvReplace(
    key: string,
    expected: unknown,
    value: unknown,
    options?: KvWriteOptions,
  ): Promise<boolean>;
  /** Deletes only if the key holds exactly `expected`. */
  kvDeleteIf(
    key: string,
    expected: unknown,
    options?: Pick<KvWriteOptions, 'fence'>,
  ): Promise<boolean>;
  /** All or nothing: see KeyValueStore.transact. */
  kvTransact(ops: KvTransactOp[], conditions?: KvCondition[]): Promise<KvTransactResult>;
  blobGet(key: string, versionId?: string, abortSignal?: AbortSignal): Promise<StoredBlob | null>;
  /** Writes a new version only if the blob is absent; null when it is not. */
  blobCreate(key: string, body: Uint8Array, options: BlobWriteOptions): Promise<BlobVersion | null>;
  /** Writes a new version only if the blob's ETag is still `etag`; null otherwise. */
  blobReplace(
    key: string,
    etag: string,
    body: Uint8Array,
    options: BlobWriteOptions,
  ): Promise<BlobVersion | null>;
  /**
   * Removes exactly one version. If it was current, the previous version
   * becomes current again (or the key is gone); any other version, such as
   * a later write by someone else with the same bytes, is untouched. An
   * empty or "null" version id is refused.
   */
  blobDeleteVersion(key: string, versionId: string): Promise<void>;
  /** Every stored version of a blob, newest first; [] when there is none. */
  blobVersions(key: string, abortSignal?: AbortSignal): Promise<BlobVersionInfo[]>;
  /** Releases anything held (the folder lock). */
  close(): Promise<void>;
}

/** A blob write landed without a version id. The run must stop: see load.ts. */
export class MissingVersionId extends Error {}

/** The target is not fit to migrate into; nothing has been written. */
export class PreflightError extends Error {}

/** The write id inside a KV value, if the migration wrote it. */
export function kvWriteId(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null;
  const marker = (value as Record<string, unknown>)[MARKER_FIELD] as
    Partial<WriteMarker> | undefined;
  return typeof marker?.writeId === 'string' ? marker.writeId : null;
}

/** A KV value without the migration's marker, for comparing content. */
export function withoutMarker(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (k !== MARKER_FIELD) out[k] = v;
  }
  return out;
}

export const kvContentHash = (value: unknown) => sha256(canonicalJson(withoutMarker(value)));

export function withMarker(value: unknown, marker: WriteMarker): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('the migration only writes JSON objects to the key-value store');
  }
  return { ...(value as Record<string, unknown>), [MARKER_FIELD]: marker };
}

/**
 * The migration's view of any of the app's storage adapters (memory, fs,
 * DynamoDB plus S3), through their own conditional operations: setIfAbsent,
 * setIfValue and deleteIfValue on the key-value store; write with
 * ifNoneMatch or ifMatch, read and deleteIfMatch on the blob store. Every
 * condition is checked by the store itself, atomically.
 */
export class AdapterMigrationStore implements MigrationStore {
  constructor(
    readonly kind: 'memory' | 'folder' | 'aws',
    readonly storage: Storage,
    private readonly onClose: () => Promise<void> = () => Promise.resolve(),
    private readonly onPreflight: () => Promise<void> = () => Promise.resolve(),
    private readonly countPages: () => Promise<number> = () => {
      throw new Error('This target cannot count its post pages');
    },
  ) {}

  preflight() {
    return this.onPreflight();
  }

  postPageCount() {
    return this.countPages();
  }

  kvGet(key: string) {
    return this.storage.kv.get<unknown>(key);
  }
  kvList(prefix: string) {
    return this.storage.kv.list(prefix);
  }
  kvCreate(key: string, value: unknown, options: KvWriteOptions = {}) {
    const { fence, ...rest } = options;
    return fence
      ? this.#fenced({ put: key, value, ifAbsent: true, ...rest }, fence)
      : this.storage.kv.setIfAbsent(key, value, rest);
  }
  kvReplace(key: string, expected: unknown, value: unknown, options: KvWriteOptions = {}) {
    const { fence, ...rest } = options;
    return fence
      ? this.#fenced({ put: key, value, ifValue: expected, ...rest }, fence)
      : this.storage.kv.setIfValue(key, expected, value, rest);
  }
  kvDeleteIf(key: string, expected: unknown, options: Pick<KvWriteOptions, 'fence'> = {}) {
    return options.fence
      ? this.#fenced({ delete: key, ifValue: expected }, options.fence)
      : this.storage.kv.deleteIfValue(key, expected);
  }
  kvTransact(ops: KvTransactOp[], conditions?: KvCondition[]) {
    return this.storage.kv.transact(ops, conditions);
  }
  /** One write plus the fence, in one transaction. False when the write's own condition failed. */
  async #fenced(op: KvTransactOp, fence: Fence): Promise<boolean> {
    const result = await this.storage.kv.transact([op], [{ key: fence.key, equals: fence.equals }]);
    if (result.ok) return true;
    if (result.reason === 'condition') {
      throw new LockLost(
        `${fence.key} no longer holds this run's lock (it expired or a successor took it); stopping`,
      );
    }
    return false;
  }
  async blobGet(
    key: string,
    versionId?: string,
    abortSignal?: AbortSignal,
  ): Promise<StoredBlob | null> {
    const b = await this.storage.blobs.read(key, versionId, abortSignal);
    return b
      ? {
          body: b.body,
          etag: b.etag,
          writeId: b.metadata[WRITE_ID_METADATA] ?? null,
          ...blobPutMetadata(b.metadata),
          // Empty only when the bucket is not versioned.
          versionId: b.versionId ?? '',
        }
      : null;
  }
  blobCreate(key: string, body: Uint8Array, options: BlobWriteOptions) {
    return this.#writeVersion(key, body, { ...putOptions(options), ifNoneMatch: '*' });
  }
  blobReplace(key: string, etag: string, body: Uint8Array, options: BlobWriteOptions) {
    return this.#writeVersion(key, body, { ...putOptions(options), ifMatch: etag });
  }
  async #writeVersion(key: string, body: Uint8Array, options: AdapterWriteOptions) {
    try {
      return await this.storage.blobs.writeVersion(key, body, options);
    } catch (err) {
      // The object was written but the store gave no version id (the bucket
      // is not versioned): this write cannot be undone exactly, so stop.
      if (err instanceof Error && /VersionId/.test(err.message)) {
        throw new MissingVersionId(
          `${key} was written but the store returned no version id; stopping. ${err.message}`,
          { cause: err },
        );
      }
      throw err;
    }
  }
  blobDeleteVersion(key: string, versionId: string) {
    if (!isAddressableVersion(versionId)) {
      return Promise.reject(
        new Error(
          `refusing to delete version "${versionId}" of ${key}: it names no single version`,
        ),
      );
    }
    return this.storage.blobs.deleteVersion(key, versionId);
  }
  async blobVersions(key: string, abortSignal?: AbortSignal): Promise<BlobVersionInfo[]> {
    const versions = await this.storage.blobs.listVersions(key, abortSignal, true);
    return versions.map((v) => ({
      versionId: v.versionId,
      current: v.current,
      writeId: v.metadata[WRITE_ID_METADATA] ?? null,
      ...blobPutMetadata(v.metadata),
    }));
  }
  close() {
    return this.onClose();
  }
}

function blobPutMetadata(metadata: Record<string, string>) {
  const runId = metadata[RUN_ID_METADATA];
  const attemptId = metadata[ATTEMPT_ID_METADATA];
  return { ...(runId ? { runId } : {}), ...(attemptId ? { attemptId } : {}) };
}

export function runIdOfWrite(writeId: string | null): string | undefined {
  return writeId?.match(/^(.+):\d+$/u)?.[1];
}

export function blobRunId(blob: Pick<StoredBlob, 'runId' | 'writeId'>): string | undefined {
  return blob.runId ?? runIdOfWrite(blob.writeId);
}

function putOptions({ writeId, runId, attemptId, ...rest }: BlobWriteOptions): AdapterWriteOptions {
  return {
    ...rest,
    metadata: {
      ...(writeId ? { [WRITE_ID_METADATA]: writeId } : {}),
      ...(runId ? { [RUN_ID_METADATA]: runId } : {}),
      ...(attemptId ? { [ATTEMPT_ID_METADATA]: attemptId } : {}),
    },
  };
}

/** A read-only view, for dry runs: every write is refused. */
export function readOnly(store: MigrationStore): MigrationStore {
  const refuse = () => Promise.reject(new Error('this target was opened read-only'));
  return {
    kind: store.kind,
    kvGet: (k) => store.kvGet(k),
    kvList: (p) => store.kvList(p),
    postPageCount: () => store.postPageCount(),
    blobGet: (key, versionId, signal) => store.blobGet(key, versionId, signal),
    blobVersions: (key, signal) => store.blobVersions(key, signal),
    preflight: () => store.preflight(),
    kvCreate: refuse,
    kvReplace: refuse,
    kvDeleteIf: refuse,
    kvTransact: refuse,
    blobCreate: refuse,
    blobReplace: refuse,
    blobDeleteVersion: refuse,
    close: () => store.close(),
  };
}

/**
 * Takes the data folder's lock (<folder>/.server.pid, the one the dev server
 * holds while it runs), for this process: the fs adapter assumes one process
 * per data folder, so the migration never writes beside a running server.
 * There is no lease to wait out: while a live process holds it, opening the
 * folder fails. A lock left by a process that is gone is replaced.
 */
async function claimFolder(dir: string, log?: (line: string) => void): Promise<() => void> {
  // The lock is per process: stores opened on the same folder in this
  // process share it, and the last one closed releases it.
  const key = path.resolve(dir);
  let held = heldFolders.get(key);
  try {
    if (!held) {
      // Port 0: not a server, but the folder is in use all the same.
      const release = await claimServerPid(dir, 0, { warn: (line) => log?.(`Warning: ${line}`) });
      held = heldFolders.get(key) ?? { count: 0, release };
      heldFolders.set(key, held);
    }
  } catch (err) {
    if (err instanceof DataDirInUseError) {
      throw new PreflightError(
        `${dir} is in use by another process (${err.message}) Stop the dev server, or let the other migration finish, before migrating or rolling back this folder`,
        { cause: err },
      );
    }
    throw err;
  }
  const claim = held;
  claim.count++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--claim.count === 0) {
      heldFolders.delete(key);
      claim.release();
    }
  };
}

const heldFolders = new Map<string, { count: number; release: () => void }>();

/**
 * A local copy of the new stack (the dev server's data folder), through the
 * app's fs adapter. Opening it for writing takes the folder's lock
 * (claimFolder), so the dev server cannot run on it meanwhile and cannot
 * start until the store is closed, and .migration/lock exclusively, so only
 * one migration or rollback writes to the folder at a time. Opening it
 * read-only (a dry run) changes nothing on disk.
 */
export async function openFolderStore(
  dir: string,
  opts: {
    owner: string;
    readOnly?: boolean;
    log?: (line: string) => void;
    /** The clock key expiry is judged by (tests). */
    now?: () => number;
  },
): Promise<MigrationStore> {
  if (opts.readOnly) {
    // A dry run changes nothing, not even the lock file: it reads through
    // the fs adapter's read-only view (no recovery, no conversion, no
    // writes), and refuses while a crash is left to recover, because what
    // it would read is not what the stack holds.
    const pending = await fsRecoveryPending(dir);
    if (pending.length > 0) {
      throw new PreflightError(
        `${dir} has leftovers of a crash that are recovered when the folder is next opened for writing: ${pending.join(', ')}. Start the dev server once (or run without --dry-run) so they are recovered, then try again`,
      );
    }
    return readOnly(
      new AdapterMigrationStore('folder', createFsStorage(dir, opts.now, { readOnly: true })),
    );
  }
  const releaseFolder = await claimFolder(dir, opts.log);
  const storage = () => createFsStorage(dir, opts.now);
  const done = () => {
    releaseFolder();
    return Promise.resolve();
  };
  const lockDir = path.join(dir, '.migration');
  const lock = path.join(lockDir, 'lock');
  const mine = `${JSON.stringify({ owner: opts.owner, pid: process.pid, at: new Date().toISOString(), id: randomUUID() })}\n`;
  try {
    await mkdir(lockDir, { recursive: true });
    const fh = await open(lock, 'wx');
    await fh.writeFile(mine);
    await fh.close();
  } catch (err) {
    releaseFolder();
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error(
        `${lock} exists: another migration or rollback is using this folder. If none is running, delete the lock file.`,
        { cause: err },
      );
    }
    throw err;
  }
  // Removed on close only while it is still ours (someone may have removed a
  // lock they took for dead, and started another run).
  const unlock = async () => {
    const now = await readFile(lock, 'utf8').catch(() => null);
    if (now === mine) await rm(lock, { force: true });
    await done();
  };
  return new AdapterMigrationStore('folder', storage(), unlock, undefined, async () => {
    const files = await readdir(path.join(dir, 'blobs', POSTS_PREFIX), {
      withFileTypes: true,
      recursive: true,
    }).catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
      throw error;
    });
    const root = path.join(dir, 'blobs', POSTS_PREFIX);
    return files.filter(
      (f) =>
        f.isFile() &&
        f.name.endsWith('.blob') &&
        (f.name !== 'healthchk.blob' || f.parentPath !== root),
    ).length;
  });
}

/** The new stack on AWS: its DynamoDB table and site bucket. */
export interface AwsClients {
  dynamo?: (region: string) => DynamoDBClient;
  /** maxAttempts 1: the client for S3 writes and deletes, which the SDK must not retry. */
  s3?: (region: string, options?: { maxAttempts?: number }) => S3Client;
}

/**
 * Two S3 clients: one for reads, with the SDK's retries, and one for PUTs
 * and DELETEs with none (maxAttempts 1). An automatic retry of a write would
 * skip the lease check made right before it and could create a second
 * version; load.ts retries those itself, after the same checks.
 */
export function s3ClientsFor(
  region: string,
  clients: AwsClients = {},
): { reads: S3Client; writes: S3Client } {
  return {
    reads: clients.s3?.(region) ?? new S3Client({ region }),
    writes: clients.s3?.(region, { maxAttempts: 1 }) ?? new S3Client({ region, maxAttempts: 1 }),
  };
}

/** The blob store: reads through `reads`, every write and delete through `writes`. */
function splitBlobStore(reads: BlobStore, writes: BlobStore): BlobStore {
  return {
    get: (key) => reads.get(key),
    read: (key, versionId, signal) => reads.read(key, versionId, signal),
    listVersions: (key, signal, markers) => reads.listVersions(key, signal, markers),
    put: (key, body, options) => writes.put(key, body, options),
    delete: (key) => writes.delete(key),
    write: (key, body, options) => writes.write(key, body, options),
    putIfAbsent: (key, body, options) => writes.putIfAbsent(key, body, options),
    deleteIfMatch: (key, etag) => writes.deleteIfMatch(key, etag),
    writeVersion: (key, body, options) => writes.writeVersion(key, body, options),
    deleteVersion: (key, versionId) => writes.deleteVersion(key, versionId),
  };
}

const httpStatus = (err: unknown) =>
  (err as { $metadata?: { httpStatusCode?: number } } | null)?.$metadata?.httpStatusCode;
const denied = (err: unknown) =>
  httpStatus(err) === 403 || (err instanceof Error && /AccessDenied|Forbidden/.test(err.name));

/**
 * Checks an AWS target before anything is written:
 *   - the bucket has versioning Enabled (every blob write must return a
 *     version id, and rollback deletes by version);
 *   - a missing key reads as "not found". Without s3:ListBucket S3 answers
 *     403 instead of 404, and every first write would fail;
 *   - versions can be listed (to find our own writes and their predecessors);
 *   - the table can be read.
 */
async function awsPreflight(
  s3: S3Client,
  bucket: string,
  table: string,
  storage: Storage,
): Promise<void> {
  let status: string | undefined;
  try {
    status = (await s3.send(new GetBucketVersioningCommand({ Bucket: bucket }))).Status;
  } catch (err) {
    if (denied(err)) {
      throw new PreflightError(
        `cannot read the versioning status of bucket ${bucket}: the role needs s3:GetBucketVersioning`,
        { cause: err },
      );
    }
    throw err;
  }
  if (status !== 'Enabled') {
    throw new PreflightError(
      `bucket ${bucket} does not have versioning enabled (status: ${status ?? 'never enabled'}); the migration needs it to undo its writes exactly`,
    );
  }
  const probe = `.migration/preflight-${randomUUID()}`;
  try {
    await storage.blobs.read(probe);
  } catch (err) {
    if (denied(err)) {
      throw new PreflightError(
        `reading a missing key in bucket ${bucket} was denied: the role needs s3:ListBucket on the bucket (without it S3 answers 403 instead of 404) and s3:GetObject on its objects`,
        { cause: err },
      );
    }
    throw err;
  }
  try {
    await storage.blobs.listVersions(probe);
  } catch (err) {
    if (denied(err)) {
      throw new PreflightError(
        `listing versions in bucket ${bucket} was denied: the role needs s3:ListBucketVersions on the bucket (and s3:GetObjectVersion on its objects)`,
        { cause: err },
      );
    }
    throw err;
  }
  try {
    await storage.kv.get(probe);
  } catch (err) {
    if (denied(err) || (err instanceof Error && err.name === 'AccessDeniedException')) {
      throw new PreflightError(
        `reading table ${table} was denied: the role needs dynamodb:GetItem`,
        {
          cause: err,
        },
      );
    }
    throw err;
  }
}

export function awsStore(
  table: string,
  bucket: string,
  region: string,
  clients: AwsClients = {},
  /** The clock key expiry is judged by (tests). */
  now?: () => number,
): MigrationStore {
  const s3 = s3ClientsFor(region, clients);
  const storage: Storage = {
    kv: new DynamoKeyValueStore({
      client: clients.dynamo?.(region) ?? new DynamoDBClient({ region }),
      tableName: table,
      ...(now ? { now } : {}),
    }),
    blobs: splitBlobStore(
      new S3BlobStore({ client: s3.reads, bucket }),
      new S3BlobStore({ client: s3.writes, bucket }),
    ),
  };
  return new AdapterMigrationStore(
    'aws',
    storage,
    () => Promise.resolve(),
    () => awsPreflight(s3.reads, bucket, table, storage),
    async () => {
      let count = 0;
      for await (const page of paginateListObjectsV2(
        { client: s3.reads },
        { Bucket: bucket, Prefix: POSTS_PREFIX },
      )) {
        count += (page.Contents ?? []).filter(
          ({ Key }) => Key && Key !== POSTS_PREFIX && Key !== `${POSTS_PREFIX}healthchk`,
        ).length;
      }
      return count;
    },
  );
}

import { addAbortSignal, Readable } from 'node:stream';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  ListObjectVersionsCommand,
  PutObjectCommand,
  type PutObjectCommandOutput,
  type S3Client,
} from '@aws-sdk/client-s3';
import {
  assertValidKey,
  toBytes,
  type BlobObject,
  type BlobPutOptions,
  type BlobStore,
  type BlobVersionInfo,
  type BlobWriteOptions,
} from './types';

// Blob keys map one to one onto object keys in the site bucket:
//   posts/{id}          rendered post page, served by CloudFront
//   content/{id}.json   post body, private (CloudFront is denied this prefix)
//   exports/{id}.zip    "download all" archives (see exports.ts)
// Conditional writes use S3's If-None-Match / If-Match on PutObject and
// If-Match on DeleteObject; ETags are S3's own. The bucket is versioned:
// writeVersion returns PutObject's VersionId, and deleteVersion removes
// exactly one version (DeleteObject with VersionId, which needs
// s3:DeleteObjectVersion; the API's own role does not have it). listVersions
// needs s3:ListBucketVersions and s3:GetObjectVersion, also not given to the
// API: the version-addressed calls are for the migration, under its own role.
//
// Missing objects. S3 answers 404 for a missing key only to a caller with
// s3:ListBucket on the whole bucket; the API's role has it only for some
// prefixes (an s3:prefix condition), so S3 answers 403 there. A 403 is never
// taken for "missing" on its own: it would hide real permission problems,
// and "is the object gone?" checks would pass by mistake. Instead the store
// lists exactly that key (ListObjectsV2, Prefix = the key, one result, which
// the prefix condition allows): not listed means missing, listed means the
// 403 was real and is thrown.

export interface S3BlobStoreOptions {
  client: S3Client;
  bucket: string;
}

function status(error: unknown): number | undefined {
  return (error as { $metadata?: { httpStatusCode?: number } } | null)?.$metadata?.httpStatusCode;
}

/** S3 refused a conditional write: 412 Precondition Failed, or 409 when a racing write won. */
function isConditionFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.name === 'PreconditionFailed' ||
    error.name === 'ConditionalRequestConflict' ||
    status(error) === 412 ||
    status(error) === 409
  );
}

/** S3's "access denied", which for a GET, HEAD or conditional write may also mean "no such key". */
function isDenied(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === 'AccessDenied' || status(error) === 403;
}

function isMissing(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.name === 'NoSuchKey' ||
    error.name === 'NoSuchVersion' ||
    error.name === 'NotFound' ||
    status(error) === 404
  );
}

export class S3BlobStore implements BlobStore {
  readonly #client: S3Client;
  readonly #bucket: string;

  constructor(options: S3BlobStoreOptions) {
    this.#client = options.client;
    this.#bucket = options.bucket;
  }

  /**
   * Whether the key exists right now, by listing exactly that key. Keys that
   * merely start with it sort after it, so the first result is enough.
   */
  async #exists(key: string, abortSignal?: AbortSignal): Promise<boolean> {
    const page = await this.#client.send(
      new ListObjectsV2Command({ Bucket: this.#bucket, Prefix: key, MaxKeys: 1 }),
      abortSignal ? { abortSignal } : undefined,
    );
    return page.Contents?.[0]?.Key === key;
  }

  /** True when `error` means the key is missing: a 404, or a 403 for a key that is not there. */
  async #isMissingKey(key: string, error: unknown, abortSignal?: AbortSignal): Promise<boolean> {
    if (isMissing(error)) return true;
    return isDenied(error) && !(await this.#exists(key, abortSignal));
  }

  #putCommand(
    key: string,
    body: string | Uint8Array,
    options: BlobWriteOptions = {},
  ): PutObjectCommand {
    assertValidKey(key);
    return new PutObjectCommand({
      Bucket: this.#bucket,
      Key: key,
      Body: toBytes(body),
      ContentType: options.contentType ?? 'application/octet-stream',
      CacheControl: options.cacheControl,
      Metadata: options.metadata,
      IfNoneMatch: options.ifNoneMatch,
      IfMatch: options.ifMatch,
    });
  }

  async put(key: string, body: string | Uint8Array, options?: BlobPutOptions): Promise<void> {
    await this.#client.send(this.#putCommand(key, body, options));
  }

  /** The PutObject result, or null when the condition failed. */
  async #conditionalPut(
    key: string,
    body: string | Uint8Array,
    options: BlobWriteOptions,
  ): Promise<PutObjectCommandOutput | null> {
    try {
      return await this.#client.send(
        this.#putCommand(key, body, options),
        options.abortSignal ? { abortSignal: options.abortSignal } : undefined,
      );
    } catch (error) {
      if (options.preserveS3Error) throw error;
      // If-Match on a missing object answers 404 (or 403): also "not your version".
      if (isConditionFailure(error)) return null;
      if (
        options.ifMatch !== undefined &&
        (await this.#isMissingKey(key, error, options.abortSignal))
      )
        return null;
      throw error;
    }
  }

  async write(key: string, body: string | Uint8Array, options: BlobWriteOptions): Promise<boolean> {
    return (await this.#conditionalPut(key, body, options)) !== null;
  }

  async writeVersion(
    key: string,
    body: string | Uint8Array,
    options: BlobWriteOptions = {},
  ): Promise<{ versionId: string } | null> {
    const result = await this.#conditionalPut(key, body, options);
    if (!result) return null;
    if (!result.VersionId) {
      // The object was written, but which version is unknown: the caller
      // cannot undo exactly this write, so it must not treat it as clean.
      throw new Error(`S3 returned no VersionId for ${key}: is versioning on for the bucket?`);
    }
    return { versionId: result.VersionId };
  }

  async deleteVersion(key: string, versionId: string): Promise<void> {
    assertValidKey(key);
    try {
      await this.#client.send(
        new DeleteObjectCommand({ Bucket: this.#bucket, Key: key, VersionId: versionId }),
      );
    } catch (error) {
      if (isMissing(error)) return;
      throw error;
    }
  }

  putIfAbsent(key: string, body: string | Uint8Array, options?: BlobPutOptions): Promise<boolean> {
    return this.write(key, body, { ...options, ifNoneMatch: '*' });
  }

  async read(
    key: string,
    versionId?: string,
    abortSignal?: AbortSignal,
  ): Promise<BlobObject | null> {
    assertValidKey(key);
    try {
      const result = await this.#client.send(
        new GetObjectCommand({
          Bucket: this.#bucket,
          Key: key,
          ...(versionId === undefined ? {} : { VersionId: versionId }),
        }),
        abortSignal ? { abortSignal } : undefined,
      );
      if (abortSignal && result.Body instanceof Readable) addAbortSignal(abortSignal, result.Body);
      const body = result.Body ? await result.Body.transformToByteArray() : new Uint8Array();
      return {
        body,
        etag: result.ETag ?? '',
        ...(result.VersionId ? { versionId: result.VersionId } : {}),
        metadata: { ...result.Metadata },
        ...(result.ContentType ? { contentType: result.ContentType } : {}),
        ...(result.CacheControl ? { cacheControl: result.CacheControl } : {}),
      };
    } catch (error) {
      if (
        versionId === undefined
          ? await this.#isMissingKey(key, error, abortSignal)
          : isMissing(error)
      )
        return null;
      throw error;
    }
  }

  async get(key: string): Promise<Uint8Array | null> {
    return (await this.read(key))?.body ?? null;
  }

  async delete(key: string): Promise<void> {
    assertValidKey(key);
    await this.#client.send(new DeleteObjectCommand({ Bucket: this.#bucket, Key: key }));
  }

  async deleteIfMatch(key: string, etag: string): Promise<boolean> {
    assertValidKey(key);
    try {
      await this.#client.send(
        new DeleteObjectCommand({ Bucket: this.#bucket, Key: key, IfMatch: etag }),
      );
      return true;
    } catch (error) {
      if (isConditionFailure(error) || (await this.#isMissingKey(key, error))) return false;
      throw error;
    }
  }

  async listVersions(
    key: string,
    abortSignal?: AbortSignal,
    includeDeleteMarkers = false,
  ): Promise<BlobVersionInfo[]> {
    assertValidKey(key);
    const found: Array<{ versionId: string; current: boolean; at: number; marker?: true }> = [];
    let keyMarker: string | undefined;
    let versionIdMarker: string | undefined;
    for (;;) {
      const page = await this.#client.send(
        new ListObjectVersionsCommand({
          Bucket: this.#bucket,
          Prefix: key,
          KeyMarker: keyMarker,
          VersionIdMarker: versionIdMarker,
        }),
        abortSignal ? { abortSignal } : undefined,
      );
      // Prefix also matches longer keys (posts/abc and posts/abcd): keep this key only.
      for (const version of page.Versions ?? []) {
        if (version.Key === key && version.VersionId !== undefined) {
          found.push({
            versionId: version.VersionId,
            current: version.IsLatest === true,
            at: version.LastModified?.getTime() ?? 0,
          });
        }
      }
      if (includeDeleteMarkers) {
        for (const marker of page.DeleteMarkers ?? []) {
          if (marker.Key === key && marker.VersionId !== undefined) {
            found.push({
              versionId: marker.VersionId,
              current: marker.IsLatest === true,
              marker: true,
              at: marker.LastModified?.getTime() ?? Number.MAX_SAFE_INTEGER,
            });
          }
        }
      }
      // Keys come in order and this key sorts before every longer one, so
      // once another key shows up there is nothing more of ours to come.
      const pastKey = [...(page.Versions ?? []), ...(page.DeleteMarkers ?? [])].some(
        (entry) => entry.Key !== key,
      );
      if (!page.IsTruncated || pastKey || page.NextKeyMarker === undefined) break;
      keyMarker = page.NextKeyMarker;
      versionIdMarker = page.NextVersionIdMarker;
    }
    const versions: BlobVersionInfo[] = [];
    if (found.some((version) => version.marker)) {
      // S3 returns markers and object versions in separate arrays. With tied
      // times, put markers first so rollback treats the order conservatively.
      found.sort((a, b) => b.at - a.at || Number(Boolean(b.marker)) - Number(Boolean(a.marker)));
    }
    for (const { versionId, current, marker } of found) {
      if (marker) {
        versions.push({ versionId, current, metadata: {} });
        continue;
      }
      try {
        const head = await this.#client.send(
          new HeadObjectCommand({ Bucket: this.#bucket, Key: key, VersionId: versionId }),
          abortSignal ? { abortSignal } : undefined,
        );
        versions.push({ versionId, current, metadata: { ...head.Metadata } });
      } catch (error) {
        // Removed since it was listed: it is not one of the key's versions any more.
        if (!isMissing(error)) throw error;
      }
    }
    return versions;
  }
}

import {
  DeleteObjectCommand,
  GetObjectCommand,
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
// s3:DeleteObjectVersion; the API's own role does not have it).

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
      return await this.#client.send(this.#putCommand(key, body, options));
    } catch (error) {
      // If-Match on a missing object answers 404: also "not your version".
      if (isConditionFailure(error) || (options.ifMatch !== undefined && isMissing(error))) {
        return null;
      }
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

  async read(key: string): Promise<BlobObject | null> {
    assertValidKey(key);
    try {
      const result = await this.#client.send(
        new GetObjectCommand({ Bucket: this.#bucket, Key: key }),
      );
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
      if (isMissing(error)) return null;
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
      if (isConditionFailure(error) || isMissing(error)) return false;
      throw error;
    }
  }
}

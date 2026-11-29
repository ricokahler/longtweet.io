import { GetObjectCommand, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { BlobStore, KeyValueStore } from './adapters/types';
import { randomId, type RandomBytes } from './ids';

// "Download all" archives. A Lambda response is capped at 6 MB, so the zip
// is not returned inline: it is stored under exports/ and the browser gets a
// short-lived link to it.
//   AWS:   S3 object under exports/ (deleted by a lifecycle rule after one
//          day) and a presigned GET URL valid for a few minutes.
//   Local: a blob plus a record that expires, served by GET /api/exports/:id.

export const EXPORTS_PREFIX = 'exports/';
export const EXPORT_LINK_TTL_SECONDS = 300;

export interface ExportLink {
  url: string;
  expiresAt: string;
}

export interface ExportStore {
  save(zip: Uint8Array, fileName: string): Promise<ExportLink>;
}

function contentDisposition(fileName: string): string {
  const safe = fileName.replace(/[^A-Za-z0-9._-]/g, '_');
  return `attachment; filename="${safe}"`;
}

export interface S3ExportStoreOptions {
  client: S3Client;
  bucket: string;
  now?: () => number;
  random?: RandomBytes;
}

export class S3ExportStore implements ExportStore {
  readonly #options: S3ExportStoreOptions;

  constructor(options: S3ExportStoreOptions) {
    this.#options = options;
  }

  async save(zip: Uint8Array, fileName: string): Promise<ExportLink> {
    const { client, bucket } = this.#options;
    const now = this.#options.now ?? Date.now;
    const key = `${EXPORTS_PREFIX}${randomId(32, this.#options.random)}.zip`;
    await client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: zip,
        ContentType: 'application/zip',
        ContentDisposition: contentDisposition(fileName),
        CacheControl: 'private, no-store',
      }),
    );
    const url = await getSignedUrl(client, new GetObjectCommand({ Bucket: bucket, Key: key }), {
      expiresIn: EXPORT_LINK_TTL_SECONDS,
    });
    return { url, expiresAt: new Date(now() + EXPORT_LINK_TTL_SECONDS * 1000).toISOString() };
  }
}

interface LocalExportRecord {
  fileName: string;
  expiresAt: string;
}

const exportRecordKey = (id: string) => `exports/${id}`;
const exportBlobKey = (id: string) => `${EXPORTS_PREFIX}${id}.zip`;

/** Local development: stores the zip as a blob behind an unguessable, expiring id. */
export class LocalExportStore implements ExportStore {
  readonly #blobs: BlobStore;
  readonly #kv: KeyValueStore;
  readonly #now: () => number;
  readonly #random: RandomBytes | undefined;

  constructor(blobs: BlobStore, kv: KeyValueStore, now: () => number, random?: RandomBytes) {
    this.#blobs = blobs;
    this.#kv = kv;
    this.#now = now;
    this.#random = random;
  }

  async save(zip: Uint8Array, fileName: string): Promise<ExportLink> {
    const id = randomId(32, this.#random);
    const expiresAtMs = this.#now() + EXPORT_LINK_TTL_SECONDS * 1000;
    const expiresAt = new Date(expiresAtMs).toISOString();
    await this.#blobs.put(exportBlobKey(id), zip, { contentType: 'application/zip' });
    await this.#kv.set<LocalExportRecord>(
      exportRecordKey(id),
      { fileName, expiresAt },
      { expiresAt: expiresAtMs },
    );
    return { url: `/api/exports/${id}`, expiresAt };
  }

  /** The archive for a link, or null when unknown or expired. */
  async open(id: string): Promise<{ zip: Uint8Array; contentDisposition: string } | null> {
    if (!/^[A-Za-z0-9_-]{32}$/.test(id)) return null;
    const record = await this.#kv.get<LocalExportRecord>(exportRecordKey(id));
    if (!record) {
      await this.#blobs.delete(exportBlobKey(id));
      return null;
    }
    const zip = await this.#blobs.get(exportBlobKey(id));
    return zip ? { zip, contentDisposition: contentDisposition(record.fileName) } : null;
  }
}

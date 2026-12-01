import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  ConditionalCheckFailedException,
  DeleteItemCommand,
  DynamoDBClient,
  GetItemCommand,
  PutItemCommand,
  QueryCommand,
  TransactWriteItemsCommand,
  UpdateItemCommand,
  type AttributeValue,
} from '@aws-sdk/client-dynamodb';
import {
  DeleteObjectCommand,
  GetBucketVersioningCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  ListObjectVersionsCommand,
  NoSuchKey,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { sdkStreamMixin } from '@smithy/util-stream';
import { mockClient } from 'aws-sdk-client-mock';

// In-memory stand-ins for the DynamoDB and S3 APIs our adapters call, built
// on aws-sdk-client-mock. They implement just enough of each command's
// semantics to run the shared storage contract against the real adapters.

type Item = Record<string, AttributeValue>;

export interface FakeDynamo {
  client: DynamoDBClient;
  items: Map<string, Item>;
  calls: () => { command: string; input: unknown }[];
}

const itemKey = (pk: string, sk: string) => `${pk}\u0000${sk}`;
const VALUE_CONDITION = '#v = :expected AND (attribute_not_exists(#e) OR #e > :now)';

export function fakeDynamo(options: { pageSize?: number } = {}): FakeDynamo {
  const client = new DynamoDBClient({ region: 'us-east-1' });
  const mock = mockClient(client);
  const items = new Map<string, Item>();
  const pageSize = options.pageSize ?? 2;

  mock.on(GetItemCommand).callsFake((input: GetItemCommand['input']) => {
    const key = input.Key ?? {};
    const item = items.get(itemKey(key.pk?.S ?? '', key.sk?.S ?? ''));
    return { Item: item ? structuredClone(item) : undefined };
  });

  const conditionFailed = () =>
    new ConditionalCheckFailedException({
      message: 'The conditional request failed',
      $metadata: {},
    });

  /** The condition expressions our adapter uses, evaluated against an item (or none). */
  const conditionHolds = (
    expression: string | undefined,
    values: Record<string, AttributeValue>,
    existing: Item | undefined,
  ): boolean => {
    if (!expression) return true;
    const now = Number(values[':now']?.N);
    const expiredAt = existing?.e?.N === undefined ? undefined : Number(existing.e.N);
    const live = existing !== undefined && !(expiredAt !== undefined && expiredAt <= now);
    if (expression === 'attribute_not_exists(pk) OR #e <= :now') return !live;
    if (expression === '#ver = :ver AND (attribute_not_exists(#e) OR #e > :now)') {
      return live && existing.ver?.S === values[':ver']?.S;
    }
    if (expression === VALUE_CONDITION) return live && existing.v?.S === values[':expected']?.S;
    throw new Error(`Unsupported condition: ${expression}`);
  };

  mock.on(PutItemCommand).callsFake((input: PutItemCommand['input']) => {
    const item = input.Item ?? {};
    const key = itemKey(item.pk?.S ?? '', item.sk?.S ?? '');
    const values = input.ExpressionAttributeValues ?? {};
    if (!conditionHolds(input.ConditionExpression, values, items.get(key))) {
      throw conditionFailed();
    }
    items.set(key, structuredClone(item));
    return {};
  });

  mock.on(DeleteItemCommand).callsFake((input: DeleteItemCommand['input']) => {
    const key = input.Key ?? {};
    const id = itemKey(key.pk?.S ?? '', key.sk?.S ?? '');
    const old = items.get(id);
    if (input.ConditionExpression && input.ConditionExpression !== VALUE_CONDITION) {
      throw new Error(`Unsupported condition: ${input.ConditionExpression}`);
    }
    if (!conditionHolds(input.ConditionExpression, input.ExpressionAttributeValues ?? {}, old)) {
      throw conditionFailed();
    }
    items.delete(id);
    return input.ReturnValues === 'ALL_OLD' && old ? { Attributes: structuredClone(old) } : {};
  });

  mock.on(TransactWriteItemsCommand).callsFake((input: TransactWriteItemsCommand['input']) => {
    const entries = input.TransactItems ?? [];
    const invalid = (message: string) =>
      Object.assign(new Error(message), { name: 'ValidationException', $metadata: {} });
    if (entries.length === 0 || entries.length > 100) {
      throw invalid('Member must have length between 1 and 100');
    }
    const targets = entries.map((entry) => {
      const key = entry.Put?.Item ?? entry.Delete?.Key ?? entry.ConditionCheck?.Key ?? {};
      return itemKey(key.pk?.S ?? '', key.sk?.S ?? '');
    });
    if (new Set(targets).size !== targets.length) {
      throw invalid('Transaction request cannot include multiple operations on one item');
    }
    // Every condition is checked against the table as it is now, then every
    // write is applied: one step, like DynamoDB.
    const reasons = entries.map((entry, index) => {
      const part = entry.Put ?? entry.Delete ?? entry.ConditionCheck;
      if (!part) throw invalid('Unsupported transaction item');
      if (entry.ConditionCheck && !part.ConditionExpression) {
        throw invalid('A ConditionCheck needs a ConditionExpression');
      }
      const held = conditionHolds(
        part.ConditionExpression,
        part.ExpressionAttributeValues ?? {},
        items.get(targets[index] ?? ''),
      );
      return { Code: held ? 'None' : 'ConditionalCheckFailed' };
    });
    if (reasons.some((reason) => reason.Code !== 'None')) {
      throw Object.assign(
        new Error('Transaction cancelled, please refer cancellation reasons for specific reasons'),
        { name: 'TransactionCanceledException', CancellationReasons: reasons, $metadata: {} },
      );
    }
    entries.forEach((entry, index) => {
      const target = targets[index] ?? '';
      if (entry.Put) items.set(target, structuredClone(entry.Put.Item ?? {}));
      else if (entry.Delete) items.delete(target);
    });
    return {};
  });

  mock.on(QueryCommand).callsFake((input: QueryCommand['input']) => {
    if (input.KeyConditionExpression !== 'pk = :pk') {
      throw new Error(`Unsupported key condition: ${input.KeyConditionExpression}`);
    }
    const pk = input.ExpressionAttributeValues?.[':pk']?.S ?? '';
    const matching = [...items.values()]
      .filter((item) => item.pk?.S === pk)
      .sort((a, b) => Buffer.compare(Buffer.from(a.sk?.S ?? ''), Buffer.from(b.sk?.S ?? '')));
    // Like DynamoDB: the start key is a position, the item need not exist.
    const startSk = input.ExclusiveStartKey?.sk?.S;
    const afterStart = (item: Item) =>
      startSk === undefined ||
      Buffer.compare(Buffer.from(item.sk?.S ?? ''), Buffer.from(startSk)) > 0;
    const remaining = matching.filter(afterStart);
    // A page ends at Limit items, or earlier (the fake's page size stands in for the 1 MB cap).
    const size = Math.min(pageSize, input.Limit ?? Number.POSITIVE_INFINITY);
    const page = remaining.slice(0, size);
    const last = page.at(-1);
    // DynamoDB returns LastEvaluatedKey whenever it stopped at Limit, even if nothing follows.
    const stopped = page.length === size && page.length > 0;
    return {
      Items: page.map((item) => structuredClone(item)),
      LastEvaluatedKey: stopped && last ? { pk: last.pk, sk: last.sk } : undefined,
    };
  });

  mock.on(UpdateItemCommand).callsFake((input: UpdateItemCommand['input']) => {
    const key = input.Key ?? {};
    const id = itemKey(key.pk?.S ?? '', key.sk?.S ?? '');
    if (input.UpdateExpression !== 'ADD #count :one SET #ttl = :ttl, #e = :e') {
      throw new Error(`Unsupported update: ${input.UpdateExpression}`);
    }
    const values = input.ExpressionAttributeValues ?? {};
    const existing = items.get(id) ?? { pk: key.pk ?? { S: '' }, sk: key.sk ?? { S: '' } };
    const count = Number(existing.count?.N ?? '0') + Number(values[':one']?.N ?? '0');
    const updated: Item = {
      ...existing,
      count: { N: String(count) },
      ttl: values[':ttl'] ?? { N: '0' },
      e: values[':e'] ?? { N: '0' },
    };
    items.set(id, updated);
    return { Attributes: { count: { N: String(count) }, ttl: updated.ttl, e: updated.e } };
  });

  return {
    client,
    items,
    calls: () =>
      mock.calls().map((call) => {
        const command = call.args[0] as { constructor: { name: string }; input: unknown };
        return { command: command.constructor.name, input: command.input };
      }),
  };
}

interface FakeS3Object {
  body: Uint8Array;
  contentType?: string;
  cacheControl?: string;
  contentDisposition?: string;
  metadata: Record<string, string>;
  etag: string;
}

/** One entry in a key's version history: an object, or (without one) a delete marker. */
export interface FakeS3Version {
  versionId: string;
  object?: FakeS3Object;
}

export interface FakeS3 {
  client: S3Client;
  /** The current object of every key that has one (no delete marker on top). */
  objects: Map<string, FakeS3Object>;
  /** Every key's versions, oldest first (versioned buckets only). */
  versions: Map<string, FakeS3Version[]>;
  calls: () => { command: string; input: unknown }[];
}

export interface FakeS3Options {
  /** Like the site bucket, versioned by default. */
  versioned?: boolean;
  /**
   * Whether the caller has s3:ListBucket on the whole bucket. Without it S3
   * answers 403 AccessDenied, not 404, when asked for a key that does not
   * exist.
   */
  listBucket?: boolean;
  /**
   * s3:ListBucket only for these prefixes (an s3:prefix condition, like the
   * API's role): ListObjectsV2 works when its Prefix starts with one of
   * them and is denied otherwise, and a missing key still answers 403,
   * because a GET carries no s3:prefix. Implies listBucket: false.
   */
  listPrefixes?: string[];
  /** Entries per ListObjectVersions page (to exercise pagination). */
  versionsPageSize?: number;
}

/**
 * S3 semantics for the calls our adapter makes. Versioned by default, like
 * the site bucket: every PutObject adds a version and returns its VersionId,
 * DeleteObject without VersionId adds a delete marker, and with VersionId
 * removes exactly that version (the one below becomes current). Unversioned,
 * puts replace and no VersionId is returned.
 */
export function fakeS3(bucket: string, options: FakeS3Options = {}): FakeS3 {
  const versioned = options.versioned ?? true;
  const listPrefixes = options.listPrefixes;
  const listBucket = listPrefixes ? false : (options.listBucket ?? true);
  const versionsPageSize = options.versionsPageSize ?? 1000;
  const client = new S3Client({ region: 'us-east-1' });
  const mock = mockClient(client);
  const objects: FakeS3['objects'] = new Map();
  const versions: FakeS3['versions'] = new Map();
  let nextVersion = 1;
  const checkBucket = (name: string | undefined) => {
    if (name !== bucket) throw new Error(`Unexpected bucket ${name}`);
  };
  /** Keeps `objects` in step with the top of each key's history. */
  const refresh = (key: string) => {
    const history = versions.get(key) ?? [];
    const top = history.at(-1);
    if (top?.object) objects.set(key, top.object);
    else objects.delete(key);
    if (history.length === 0) versions.delete(key);
  };
  const newVersionId = () => `v${String(nextVersion++).padStart(6, '0')}.fake`;
  const noSuchKey = () =>
    new NoSuchKey({
      message: 'The specified key does not exist.',
      $metadata: { httpStatusCode: 404 },
    });
  const accessDenied = () =>
    Object.assign(new Error('Access Denied'), {
      name: 'AccessDenied',
      $metadata: { httpStatusCode: 403 },
    });
  /** What a GET of a missing key gets: 404 with s3:ListBucket, 403 without. */
  const missingForGet = () => (listBucket ? noSuchKey() : accessDenied());
  /** The same for HEAD, whose 404 has no error body (the SDK names it NotFound). */
  const missingForHead = () =>
    listBucket
      ? Object.assign(new Error('NotFound'), {
          name: 'NotFound',
          $metadata: { httpStatusCode: 404 },
        })
      : accessDenied();
  const noSuchVersion = () =>
    Object.assign(new Error('The specified version does not exist.'), {
      name: 'NoSuchVersion',
      $metadata: { httpStatusCode: 404 },
    });

  const preconditionFailed = () =>
    Object.assign(new Error('At least one of the pre-conditions you specified did not hold'), {
      name: 'PreconditionFailed',
      $metadata: { httpStatusCode: 412 },
    });

  /** The object a read names: the current one, or exactly the version asked for. */
  const lookUp = (
    key: string,
    versionId: string | undefined,
    missing: () => Error,
  ): { object: FakeS3Object; versionId: string | undefined } => {
    if (versionId === undefined) {
      const object = objects.get(key);
      if (!object) throw missing();
      return { object, versionId: versioned ? versions.get(key)?.at(-1)?.versionId : undefined };
    }
    const history = versions.get(key);
    if (!history) throw missing();
    const version = history.find((entry) => entry.versionId === versionId);
    if (!version) throw noSuchVersion();
    if (!version.object) {
      // Asking for a delete marker by id.
      throw Object.assign(new Error('The specified method is not allowed against this resource.'), {
        name: 'MethodNotAllowed',
        $metadata: { httpStatusCode: 405 },
      });
    }
    return { object: version.object, versionId };
  };

  mock.on(PutObjectCommand).callsFake((input: PutObjectCommand['input']) => {
    checkBucket(input.Bucket);
    const body = input.Body;
    let bytes: Uint8Array;
    if (typeof body === 'string') bytes = new TextEncoder().encode(body);
    else if (body instanceof Uint8Array) bytes = body.slice();
    else throw new Error('Fake S3 only accepts string or Uint8Array bodies');
    const key = input.Key ?? '';
    // Evaluate the condition against the current version when the PUT lands.
    const existing = objects.get(key);
    if (input.IfNoneMatch === '*' && existing) throw preconditionFailed();
    if (input.IfMatch !== undefined) {
      // A conditional request on a missing key: 404, or 403 without s3:ListBucket.
      if (!existing) throw missingForGet();
      if (existing.etag !== input.IfMatch) throw preconditionFailed();
    }
    // S3's ETag for a single-part upload: the quoted MD5 of the body.
    const etag = `"${createHash('md5').update(bytes).digest('hex')}"`;
    const object: FakeS3Object = {
      body: bytes,
      contentType: input.ContentType,
      cacheControl: input.CacheControl,
      contentDisposition: input.ContentDisposition,
      metadata: { ...input.Metadata },
      etag,
    };
    if (!versioned) {
      objects.set(key, object);
      return { ETag: etag };
    }
    const versionId = newVersionId();
    versions.set(key, [...(versions.get(key) ?? []), { versionId, object }]);
    refresh(key);
    return { ETag: etag, VersionId: versionId };
  });

  mock.on(GetObjectCommand).callsFake((input: GetObjectCommand['input']) => {
    checkBucket(input.Bucket);
    const { object, versionId } = lookUp(input.Key ?? '', input.VersionId, missingForGet);
    return {
      Body: sdkStreamMixin(Readable.from([Buffer.from(object.body)])),
      ContentType: object.contentType,
      CacheControl: object.cacheControl,
      Metadata: { ...object.metadata },
      ETag: object.etag,
      ...(versionId === undefined ? {} : { VersionId: versionId }),
    };
  });

  mock.on(HeadObjectCommand).callsFake((input: HeadObjectCommand['input']) => {
    checkBucket(input.Bucket);
    const { object, versionId } = lookUp(input.Key ?? '', input.VersionId, missingForHead);
    return {
      ContentLength: object.body.length,
      ContentType: object.contentType,
      CacheControl: object.cacheControl,
      Metadata: { ...object.metadata },
      ETag: object.etag,
      ...(versionId === undefined ? {} : { VersionId: versionId }),
    };
  });

  mock.on(ListObjectsV2Command).callsFake((input: ListObjectsV2Command['input']) => {
    checkBucket(input.Bucket);
    const prefix = input.Prefix ?? '';
    const allowed = listBucket || (listPrefixes ?? []).some((p) => prefix.startsWith(p));
    if (!allowed) throw accessDenied();
    const keys = [...objects.keys()]
      .filter((key) => key.startsWith(prefix))
      .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    const page = keys.slice(0, input.MaxKeys ?? 1000);
    return {
      Contents: page.map((key) => ({ Key: key, ETag: objects.get(key)?.etag })),
      KeyCount: page.length,
      IsTruncated: page.length < keys.length,
    };
  });

  mock.on(GetBucketVersioningCommand).callsFake((input: GetBucketVersioningCommand['input']) => {
    checkBucket(input.Bucket);
    return versioned ? { Status: 'Enabled' } : {};
  });

  mock.on(ListObjectVersionsCommand).callsFake((input: ListObjectVersionsCommand['input']) => {
    checkBucket(input.Bucket);
    const prefix = input.Prefix ?? '';
    // Keys in byte order; within a key, newest first. Like S3.
    const byBytes = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
    const keys = versioned ? [...versions.keys()] : [...objects.keys()];
    const entries = keys
      .filter((key) => key.startsWith(prefix))
      .sort(byBytes)
      .flatMap((key) => {
        if (!versioned) {
          const object = objects.get(key);
          return object ? [{ key, versionId: 'null', object, latest: true }] : [];
        }
        const history = versions.get(key) ?? [];
        return [...history]
          .reverse()
          .map((entry, index) => ({ key, ...entry, latest: index === 0 }));
      });
    let start = 0;
    if (input.KeyMarker !== undefined) {
      const marker = entries.findIndex(
        (entry) =>
          entry.key === input.KeyMarker &&
          (input.VersionIdMarker === undefined || entry.versionId === input.VersionIdMarker),
      );
      start = marker === -1 ? entries.length : marker + 1;
    }
    const size = Math.min(versionsPageSize, input.MaxKeys ?? 1000);
    const page = entries.slice(start, start + size);
    const last = page.at(-1);
    const truncated = start + size < entries.length;
    const lastModified = (versionId: string) => new Date(Number(versionId.slice(1, 7)) || 0);
    return {
      Versions: page
        .filter((entry) => entry.object)
        .map((entry) => ({
          Key: entry.key,
          VersionId: entry.versionId,
          IsLatest: entry.latest,
          LastModified: lastModified(entry.versionId),
          ETag: entry.object?.etag,
          Size: entry.object?.body.length,
        })),
      DeleteMarkers: page
        .filter((entry) => !entry.object)
        .map((entry) => ({
          Key: entry.key,
          VersionId: entry.versionId,
          IsLatest: entry.latest,
          LastModified: lastModified(entry.versionId),
        })),
      IsTruncated: truncated,
      ...(truncated && last
        ? { NextKeyMarker: last.key, NextVersionIdMarker: last.versionId }
        : {}),
    };
  });

  mock.on(DeleteObjectCommand).callsFake((input: DeleteObjectCommand['input']) => {
    checkBucket(input.Bucket);
    const key = input.Key ?? '';
    if (input.VersionId !== undefined) {
      if (!versioned) throw new Error('Fake S3: VersionId on an unversioned bucket');
      // Removes exactly that version; a missing one is not an error.
      versions.set(
        key,
        (versions.get(key) ?? []).filter((v) => v.versionId !== input.VersionId),
      );
      refresh(key);
      return { VersionId: input.VersionId };
    }
    const existing = objects.get(key);
    if (input.IfMatch !== undefined) {
      // A conditional request on a missing key: 404, or 403 without s3:ListBucket.
      if (!existing) throw missingForGet();
      if (existing.etag !== input.IfMatch) throw preconditionFailed();
    }
    if (!versioned) {
      objects.delete(key);
      return {};
    }
    const versionId = newVersionId();
    versions.set(key, [...(versions.get(key) ?? []), { versionId }]);
    refresh(key);
    return { DeleteMarker: true, VersionId: versionId };
  });

  return {
    client,
    objects,
    versions,
    calls: () =>
      mock.calls().map((call) => {
        const command = call.args[0] as { constructor: { name: string }; input: unknown };
        return { command: command.constructor.name, input: command.input };
      }),
  };
}

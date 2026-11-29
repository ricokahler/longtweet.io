import { Readable } from 'node:stream';
import {
  ConditionalCheckFailedException,
  DeleteItemCommand,
  DynamoDBClient,
  GetItemCommand,
  PutItemCommand,
  QueryCommand,
  UpdateItemCommand,
  type AttributeValue,
} from '@aws-sdk/client-dynamodb';
import {
  DeleteObjectCommand,
  GetObjectCommand,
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

  mock.on(PutItemCommand).callsFake((input: PutItemCommand['input']) => {
    const item = input.Item ?? {};
    const key = itemKey(item.pk?.S ?? '', item.sk?.S ?? '');
    if (input.ConditionExpression) {
      // Only the condition our adapter uses: attribute_not_exists(pk) OR #e <= :now
      if (input.ConditionExpression !== 'attribute_not_exists(pk) OR #e <= :now') {
        throw new Error(`Unsupported condition: ${input.ConditionExpression}`);
      }
      const existing = items.get(key);
      const now = Number(input.ExpressionAttributeValues?.[':now']?.N);
      const expiredAt = existing?.e?.N === undefined ? undefined : Number(existing.e.N);
      if (existing && !(expiredAt !== undefined && expiredAt <= now)) {
        throw new ConditionalCheckFailedException({
          message: 'The conditional request failed',
          $metadata: {},
        });
      }
    }
    items.set(key, structuredClone(item));
    return {};
  });

  mock.on(DeleteItemCommand).callsFake((input: DeleteItemCommand['input']) => {
    const key = input.Key ?? {};
    items.delete(itemKey(key.pk?.S ?? '', key.sk?.S ?? ''));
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
    const startSk = input.ExclusiveStartKey?.sk?.S;
    const startIndex =
      startSk === undefined ? 0 : matching.findIndex((i) => i.sk?.S === startSk) + 1;
    const page = matching.slice(startIndex, startIndex + pageSize);
    const last = page.at(-1);
    const more = startIndex + pageSize < matching.length;
    return {
      Items: page.map((item) => structuredClone(item)),
      LastEvaluatedKey: more && last ? { pk: last.pk, sk: last.sk } : undefined,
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

export interface FakeS3 {
  client: S3Client;
  objects: Map<string, { body: Uint8Array; contentType?: string; cacheControl?: string }>;
}

export function fakeS3(bucket: string): FakeS3 {
  const client = new S3Client({ region: 'us-east-1' });
  const mock = mockClient(client);
  const objects: FakeS3['objects'] = new Map();
  const checkBucket = (name: string | undefined) => {
    if (name !== bucket) throw new Error(`Unexpected bucket ${name}`);
  };

  mock.on(PutObjectCommand).callsFake((input: PutObjectCommand['input']) => {
    checkBucket(input.Bucket);
    const body = input.Body;
    let bytes: Uint8Array;
    if (typeof body === 'string') bytes = new TextEncoder().encode(body);
    else if (body instanceof Uint8Array) bytes = body.slice();
    else throw new Error('Fake S3 only accepts string or Uint8Array bodies');
    objects.set(input.Key ?? '', {
      body: bytes,
      contentType: input.ContentType,
      cacheControl: input.CacheControl,
    });
    return {};
  });

  mock.on(GetObjectCommand).callsFake((input: GetObjectCommand['input']) => {
    checkBucket(input.Bucket);
    const object = objects.get(input.Key ?? '');
    if (!object) {
      throw new NoSuchKey({
        message: 'The specified key does not exist.',
        $metadata: { httpStatusCode: 404 },
      });
    }
    return {
      Body: sdkStreamMixin(Readable.from([Buffer.from(object.body)])),
      ContentType: object.contentType,
    };
  });

  mock.on(DeleteObjectCommand).callsFake((input: DeleteObjectCommand['input']) => {
    checkBucket(input.Bucket);
    objects.delete(input.Key ?? '');
    return {};
  });

  return { client, objects };
}

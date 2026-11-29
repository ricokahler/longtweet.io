import {
  ConditionalCheckFailedException,
  DeleteItemCommand,
  GetItemCommand,
  PutItemCommand,
  QueryCommand,
  type AttributeValue,
  type DynamoDBClient,
} from '@aws-sdk/client-dynamodb';
import {
  assertValidKey,
  assertValidPrefix,
  isExpired,
  type KeyValueStore,
  type KvSetOptions,
} from './types';

// One table, two string key attributes:
//   pk = the key up to its last "/"   e.g. "user-posts/l-abc"
//   sk = the rest                     e.g. "Xy12_ab-9"
// so list("user-posts/l-abc/") is a single Query on one partition.
// Values are stored as a JSON string in "v". Items with an expiry also get
// "e" (epoch ms, checked on every read) and "ttl" (epoch seconds, the
// attribute DynamoDB's TTL feature uses to delete them in the background).

export const TTL_ATTRIBUTE = 'ttl';

export function splitKey(key: string): { pk: string; sk: string } {
  const index = key.lastIndexOf('/');
  if (index === -1) return { pk: '/', sk: key };
  return { pk: key.slice(0, index), sk: key.slice(index + 1) };
}

export interface DynamoKeyValueStoreOptions {
  client: DynamoDBClient;
  tableName: string;
  now?: () => number;
}

export class DynamoKeyValueStore implements KeyValueStore {
  readonly #client: DynamoDBClient;
  readonly #table: string;
  readonly #now: () => number;

  constructor(options: DynamoKeyValueStoreOptions) {
    this.#client = options.client;
    this.#table = options.tableName;
    this.#now = options.now ?? Date.now;
  }

  #key(key: string): Record<string, AttributeValue> {
    assertValidKey(key);
    const { pk, sk } = splitKey(key);
    return { pk: { S: pk }, sk: { S: sk } };
  }

  #item(key: string, value: unknown, options?: KvSetOptions): Record<string, AttributeValue> {
    const item: Record<string, AttributeValue> = {
      ...this.#key(key),
      v: { S: JSON.stringify(value) },
    };
    if (options?.expiresAt !== undefined) {
      item.e = { N: String(options.expiresAt) };
      item[TTL_ATTRIBUTE] = { N: String(Math.ceil(options.expiresAt / 1000)) };
    }
    return item;
  }

  #expired(item: Record<string, AttributeValue>): boolean {
    const e = item.e?.N;
    return e !== undefined && isExpired(Number(e), this.#now());
  }

  async get<T>(key: string): Promise<T | null> {
    const result = await this.#client.send(
      new GetItemCommand({ TableName: this.#table, Key: this.#key(key), ConsistentRead: true }),
    );
    const item = result.Item;
    if (!item || this.#expired(item)) return null;
    const json = item.v?.S;
    return json === undefined ? null : (JSON.parse(json) as T);
  }

  async set<T>(key: string, value: T, options?: KvSetOptions): Promise<void> {
    await this.#client.send(
      new PutItemCommand({ TableName: this.#table, Item: this.#item(key, value, options) }),
    );
  }

  async setIfAbsent<T>(key: string, value: T, options?: KvSetOptions): Promise<boolean> {
    try {
      await this.#client.send(
        new PutItemCommand({
          TableName: this.#table,
          Item: this.#item(key, value, options),
          // Expired items may linger until DynamoDB's TTL sweep; they count as absent.
          ConditionExpression: 'attribute_not_exists(pk) OR #e <= :now',
          ExpressionAttributeNames: { '#e': 'e' },
          ExpressionAttributeValues: { ':now': { N: String(this.#now()) } },
        }),
      );
      return true;
    } catch (error) {
      if (error instanceof ConditionalCheckFailedException) return false;
      if (error instanceof Error && error.name === 'ConditionalCheckFailedException') return false;
      throw error;
    }
  }

  async delete(key: string): Promise<void> {
    await this.#client.send(new DeleteItemCommand({ TableName: this.#table, Key: this.#key(key) }));
  }

  async list(prefix: string): Promise<string[]> {
    assertValidPrefix(prefix);
    const pk = prefix.slice(0, -1);
    const keys: string[] = [];
    let startKey: Record<string, AttributeValue> | undefined;
    do {
      const page = await this.#client.send(
        new QueryCommand({
          TableName: this.#table,
          KeyConditionExpression: 'pk = :pk',
          ExpressionAttributeValues: { ':pk': { S: pk } },
          ProjectionExpression: 'sk, #e',
          ExpressionAttributeNames: { '#e': 'e' },
          ConsistentRead: true,
          ExclusiveStartKey: startKey,
        }),
      );
      for (const item of page.Items ?? []) {
        const sk = item.sk?.S;
        if (sk !== undefined && !this.#expired(item)) keys.push(prefix + sk);
      }
      startKey = page.LastEvaluatedKey;
    } while (startKey);
    return keys.sort();
  }
}

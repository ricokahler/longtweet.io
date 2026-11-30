import {
  ConditionalCheckFailedException,
  DeleteItemCommand,
  GetItemCommand,
  PutItemCommand,
  QueryCommand,
  TransactWriteItemsCommand,
  type AttributeValue,
  type CancellationReason,
  type TransactWriteItem,
  type DynamoDBClient,
} from '@aws-sdk/client-dynamodb';
import {
  assertValidKey,
  assertValidPage,
  assertValidPrefix,
  assertValidTransaction,
  canonicalJson,
  isExpired,
  newVersion,
  type KeyValueStore,
  type KvCondition,
  type KvPage,
  type KvPageOptions,
  type KvTransactOp,
  type KvTransactResult,
  type KvSetOptions,
  type Versioned,
} from './types';

// One table, two string key attributes:
//   pk = the key up to its last "/"   e.g. "user-posts/l-abc"
//   sk = the rest                     e.g. "Xy12_ab-9"
// so list("user-posts/l-abc/") is a single Query on one partition, and
// listPage() the same Query with Limit and ExclusiveStartKey.
// Values are stored as a JSON string in "v". Items with an expiry also get
// "e" (epoch ms, checked on every read) and "ttl" (epoch seconds, the
// attribute DynamoDB's TTL feature uses to delete them in the background).

export const TTL_ATTRIBUTE = 'ttl';

const VALUE_CONDITION = '#v = :expected AND (attribute_not_exists(#e) OR #e > :now)';
const ABSENT_CONDITION = 'attribute_not_exists(pk) OR #e <= :now';
const TRANSACT_ATTEMPTS = 4;

/** A cancelled transaction's per-item reasons, or null for any other error. */
function cancellationReasons(error: unknown): CancellationReason[] | null {
  if (!(error instanceof Error) || error.name !== 'TransactionCanceledException') return null;
  return (error as { CancellationReasons?: CancellationReason[] }).CancellationReasons ?? [];
}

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
      // Canonical JSON, so a stored value can be compared with an expected one.
      v: { S: canonicalJson(value) },
      ver: { S: newVersion() },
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
      if (isConditionFailure(error)) return false;
      throw error;
    }
  }

  #parse<T>(item: Record<string, AttributeValue> | undefined): T | null {
    if (!item || this.#expired(item)) return null;
    const json = item.v?.S;
    return json === undefined ? null : (JSON.parse(json) as T);
  }

  async getVersioned<T>(key: string): Promise<Versioned<T> | null> {
    const result = await this.#client.send(
      new GetItemCommand({ TableName: this.#table, Key: this.#key(key), ConsistentRead: true }),
    );
    const value = this.#parse<T>(result.Item);
    if (value === null) return null;
    return { value, version: result.Item?.ver?.S ?? '' };
  }

  async setIfVersion<T>(
    key: string,
    value: T,
    version: string,
    options?: KvSetOptions,
  ): Promise<boolean> {
    try {
      await this.#client.send(
        new PutItemCommand({
          TableName: this.#table,
          Item: this.#item(key, value, options),
          ConditionExpression: '#ver = :ver AND (attribute_not_exists(#e) OR #e > :now)',
          ExpressionAttributeNames: { '#ver': 'ver', '#e': 'e' },
          ExpressionAttributeValues: {
            ':ver': { S: version },
            ':now': { N: String(this.#now()) },
          },
        }),
      );
      return true;
    } catch (error) {
      if (isConditionFailure(error)) return false;
      throw error;
    }
  }

  async take<T>(key: string): Promise<T | null> {
    // DeleteItem returns the old item to exactly one of several racing callers.
    const result = await this.#client.send(
      new DeleteItemCommand({
        TableName: this.#table,
        Key: this.#key(key),
        ReturnValues: 'ALL_OLD',
      }),
    );
    return this.#parse<T>(result.Attributes);
  }

  async setIfValue<T>(
    key: string,
    expected: T,
    value: T,
    options?: KvSetOptions,
  ): Promise<boolean> {
    try {
      await this.#client.send(
        new PutItemCommand({
          TableName: this.#table,
          Item: this.#item(key, value, options),
          ConditionExpression: '#v = :expected AND (attribute_not_exists(#e) OR #e > :now)',
          ExpressionAttributeNames: { '#v': 'v', '#e': 'e' },
          ExpressionAttributeValues: {
            ':expected': { S: canonicalJson(expected) },
            ':now': { N: String(this.#now()) },
          },
        }),
      );
      return true;
    } catch (error) {
      if (isConditionFailure(error)) return false;
      throw error;
    }
  }

  async deleteIfValue<T>(key: string, expected: T): Promise<boolean> {
    try {
      await this.#client.send(
        new DeleteItemCommand({
          TableName: this.#table,
          Key: this.#key(key),
          ConditionExpression: '#v = :expected AND (attribute_not_exists(#e) OR #e > :now)',
          ExpressionAttributeNames: { '#v': 'v', '#e': 'e' },
          ExpressionAttributeValues: {
            ':expected': { S: canonicalJson(expected) },
            ':now': { N: String(this.#now()) },
          },
        }),
      );
      return true;
    } catch (error) {
      if (isConditionFailure(error)) return false;
      throw error;
    }
  }

  async delete(key: string): Promise<void> {
    await this.#client.send(new DeleteItemCommand({ TableName: this.#table, Key: this.#key(key) }));
  }

  async transact(ops: KvTransactOp[], conditions: KvCondition[] = []): Promise<KvTransactResult> {
    assertValidTransaction(ops, conditions);
    for (let attempt = 1; ; attempt++) {
      const now = String(this.#now());
      const valueCondition = (expected: unknown) => ({
        ConditionExpression: VALUE_CONDITION,
        ExpressionAttributeNames: { '#v': 'v', '#e': 'e' },
        ExpressionAttributeValues: {
          ':expected': { S: canonicalJson(expected) },
          ':now': { N: now },
        },
      });
      const absentCondition = {
        ConditionExpression: ABSENT_CONDITION,
        ExpressionAttributeNames: { '#e': 'e' },
        ExpressionAttributeValues: { ':now': { N: now } },
      };
      const items: TransactWriteItem[] = [
        ...ops.map((op): TransactWriteItem => {
          if (!('put' in op)) {
            return {
              Delete: {
                TableName: this.#table,
                Key: this.#key(op.delete),
                ...valueCondition(op.ifValue),
              },
            };
          }
          const options = op.expiresAt === undefined ? {} : { expiresAt: op.expiresAt };
          const put = { TableName: this.#table, Item: this.#item(op.put, op.value, options) };
          if (op.ifAbsent) {
            return {
              Put: {
                ...put,
                ...absentCondition,
              },
            };
          }
          return {
            Put: op.ifValue === undefined ? put : { ...put, ...valueCondition(op.ifValue) },
          };
        }),
        ...conditions.map((condition): TransactWriteItem => ({
          ConditionCheck: {
            TableName: this.#table,
            Key: this.#key(condition.key),
            ...('ifAbsent' in condition ? absentCondition : valueCondition(condition.equals)),
          },
        })),
      ];
      try {
        await this.#client.send(new TransactWriteItemsCommand({ TransactItems: items }));
        return { ok: true };
      } catch (error) {
        const reasons = cancellationReasons(error);
        if (!reasons) throw error;
        // Which items failed their condition, in item order (ops first).
        const failed = reasons.findIndex((reason) => reason.Code === 'ConditionalCheckFailed');
        if (failed !== -1) {
          return failed < ops.length
            ? { ok: false, reason: 'op', index: failed }
            : { ok: false, reason: 'condition', index: failed - ops.length };
        }
        // Cancelled for another reason, typically a conflict with another
        // transaction on one of the items. Nothing was written: try again.
        const conflict = reasons.some((reason) => reason.Code === 'TransactionConflict');
        if (!conflict || attempt >= TRANSACT_ATTEMPTS) throw error;
        await new Promise((resolve) => setTimeout(resolve, 20 * attempt));
      }
    }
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

  async listPage(prefix: string, options: KvPageOptions): Promise<KvPage> {
    const after = assertValidPage(prefix, options);
    const pk = prefix.slice(0, -1);
    const keys: string[] = [];
    let startKey: Record<string, AttributeValue> | undefined =
      after === null ? undefined : { pk: { S: pk }, sk: { S: after.slice(prefix.length) } };
    // One key more than asked for tells whether another page follows.
    // Expired items are skipped here, so a Query can come back short.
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
          Limit: options.limit + 1 - keys.length,
        }),
      );
      for (const item of page.Items ?? []) {
        const sk = item.sk?.S;
        if (sk !== undefined && !this.#expired(item)) keys.push(prefix + sk);
      }
      startKey = page.LastEvaluatedKey;
    } while (startKey && keys.length <= options.limit);
    if (keys.length <= options.limit) return { keys, next: null };
    const pageKeys = keys.slice(0, options.limit);
    return { keys: pageKeys, next: pageKeys.at(-1) ?? null };
  }
}

function isConditionFailure(error: unknown): boolean {
  return (
    error instanceof ConditionalCheckFailedException ||
    (error instanceof Error && error.name === 'ConditionalCheckFailedException')
  );
}

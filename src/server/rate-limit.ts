import { UpdateItemCommand, type DynamoDBClient } from '@aws-sdk/client-dynamodb';

// Fixed-window rate limits. Each window is a counter keyed by the window's
// start time ("time bucket").
//   Memory: one process (local development, tests).
//   DynamoDB: shared by every Lambda instance; an atomic ADD per hit, and
//   the counter expires through the table's TTL attribute.

export interface RateLimitResult {
  allowed: boolean;
  /** Seconds until the current window ends. */
  retryAfterSeconds: number;
}

export interface RateLimiter {
  hit(bucket: string, limit: number, windowMs: number): Promise<RateLimitResult>;
}

function windowStart(now: number, windowMs: number): number {
  return Math.floor(now / windowMs) * windowMs;
}

function retryAfter(now: number, start: number, windowMs: number): number {
  return Math.max(1, Math.ceil((start + windowMs - now) / 1000));
}

export class MemoryRateLimiter implements RateLimiter {
  readonly #counts = new Map<string, { start: number; count: number }>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  hit(bucket: string, limit: number, windowMs: number): Promise<RateLimitResult> {
    const now = this.#now();
    const start = windowStart(now, windowMs);
    const current = this.#counts.get(bucket);
    const entry = current && current.start === start ? current : { start, count: 0 };
    entry.count += 1;
    this.#counts.set(bucket, entry);
    if (this.#counts.size > 10_000) {
      for (const [key, value] of this.#counts) {
        if (value.start + windowMs <= now) this.#counts.delete(key);
      }
    }
    return Promise.resolve({
      allowed: entry.count <= limit,
      retryAfterSeconds: retryAfter(now, start, windowMs),
    });
  }
}

export interface DynamoRateLimiterOptions {
  client: DynamoDBClient;
  tableName: string;
  now?: () => number;
}

export class DynamoRateLimiter implements RateLimiter {
  readonly #client: DynamoDBClient;
  readonly #table: string;
  readonly #now: () => number;

  constructor(options: DynamoRateLimiterOptions) {
    this.#client = options.client;
    this.#table = options.tableName;
    this.#now = options.now ?? Date.now;
  }

  async hit(bucket: string, limit: number, windowMs: number): Promise<RateLimitResult> {
    const now = this.#now();
    const start = windowStart(now, windowMs);
    const expiresAt = start + windowMs;
    const result = await this.#client.send(
      new UpdateItemCommand({
        TableName: this.#table,
        Key: { pk: { S: `ratelimit/${bucket}` }, sk: { S: String(start) } },
        UpdateExpression: 'ADD #count :one SET #ttl = :ttl, #e = :e',
        ExpressionAttributeNames: { '#count': 'count', '#ttl': 'ttl', '#e': 'e' },
        ExpressionAttributeValues: {
          ':one': { N: '1' },
          ':ttl': { N: String(Math.ceil(expiresAt / 1000) + 60) },
          ':e': { N: String(expiresAt) },
        },
        ReturnValues: 'UPDATED_NEW',
      }),
    );
    const count = Number(result.Attributes?.count?.N ?? '1');
    return { allowed: count <= limit, retryAfterSeconds: retryAfter(now, start, windowMs) };
  }
}

import {
  assertValidKey,
  assertValidTransaction,
  newVersion,
  type KvCondition,
  type KvSetOptions,
  type KvTransactOp,
  type KvTransactResult,
  type Versioned,
} from '../adapters/types';
import type { AdminStore } from '../admin/sessions';
import { parameter, type DataApi } from './data';

type Operation = {
  key: string;
  value?: unknown;
  expected?: unknown;
  absent?: true;
  remove?: true;
  expiresAt?: number;
  ifVersion?: string;
  version?: string;
};

export class PostgresOwnerStore implements AdminStore {
  constructor(
    private readonly db: Pick<DataApi, 'json'>,
    private readonly now = Date.now,
  ) {}

  getVersioned<T>(key: string): Promise<Versioned<T> | null> {
    assertValidKey(key);
    return this.db.json(
      `SELECT COALESCE((SELECT jsonb_build_object('value', value, 'version', version)
        FROM owner_state WHERE key = :key AND (expires_at IS NULL OR expires_at > :now_ms)), 'null'::jsonb)::text`,
      [parameter('key', key), parameter('now_ms', this.now())],
    );
  }

  async get<T>(key: string): Promise<T | null> {
    return (await this.getVersioned<T>(key))?.value ?? null;
  }

  async set<T>(key: string, value: T, options?: KvSetOptions): Promise<void> {
    await this.apply([{ key, value, expiresAt: options?.expiresAt, version: newVersion() }]);
  }

  async setIfVersion<T>(
    key: string,
    value: T,
    version: string,
    options?: KvSetOptions,
  ): Promise<boolean> {
    return (
      await this.apply([
        { key, value, ifVersion: version, expiresAt: options?.expiresAt, version: newVersion() },
      ])
    ).ok;
  }

  async delete(key: string): Promise<void> {
    await this.apply([{ key, remove: true }]);
  }

  take<T>(key: string): Promise<T | null> {
    assertValidKey(key);
    return this.db.json('SELECT owner_take(:key, :now_ms)::text', [
      parameter('key', key),
      parameter('now_ms', this.now()),
    ]);
  }

  transact(ops: KvTransactOp[], conditions: KvCondition[] = []) {
    assertValidTransaction(ops, conditions);
    return this.apply(
      ops.map((op): Operation =>
        'put' in op
          ? {
              key: op.put,
              value: op.value,
              absent: op.ifAbsent,
              expected: op.ifValue,
              expiresAt: op.expiresAt,
              version: newVersion(),
            }
          : { key: op.delete, expected: op.ifValue, remove: true },
      ),
      conditions,
    );
  }

  private apply(ops: Operation[], checks: KvCondition[] = []) {
    for (const op of ops) assertValidKey(op.key);
    return this.db.json<KvTransactResult>(
      'SELECT owner_apply(CAST(:ops AS jsonb), CAST(:checks AS jsonb), :now_ms)::text',
      [
        parameter('ops', JSON.stringify(ops)),
        parameter('checks', JSON.stringify(checks)),
        parameter('now_ms', this.now()),
      ],
    );
  }
}

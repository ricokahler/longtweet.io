import type { KeyValueStore } from '../adapters/types';
import { newSecret, sha256Hex } from '../ids';
import type { Passkey } from './passkeys';

export type AdminStore = Pick<
  KeyValueStore,
  'get' | 'getVersioned' | 'set' | 'setIfVersion' | 'take' | 'transact' | 'delete'
>;

export const ADMIN_KEY = 'admin/owner';
export const MAX_PASSKEYS = 5;
const HOUR = 60 * 60_000;

export interface Owner {
  generation: string;
  keys: Passkey[];
}

interface StoredSession {
  generation: string;
  startedAt: number;
  expiresAt: number;
}

export interface AdminSession {
  key: string;
  value: StoredSession;
  owner: Owner;
}

export const isSecret = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);

export async function createAdminSession(kv: AdminStore, owner: Owner, now: number) {
  const token = newSecret();
  const expiresAt = now + HOUR;
  await kv.set<StoredSession>(
    `admin-sessions/${sha256Hex(token)}`,
    { generation: owner.generation, startedAt: now, expiresAt },
    { expiresAt },
  );
  return { token, expiresAt };
}

export async function resolveAdminSession(
  kv: AdminStore,
  authorization: string | undefined,
  now: () => number,
): Promise<AdminSession | null> {
  const token = authorization?.match(/^Bearer (\S+)$/i)?.[1];
  if (!isSecret(token)) return null;
  const key = `admin-sessions/${sha256Hex(token)}`;
  for (let attempt = 0; attempt < 8; attempt++) {
    const current = await kv.getVersioned<StoredSession>(key);
    if (!current || current.value.expiresAt <= now()) return null;
    const owner = await kv.get<Owner>(ADMIN_KEY);
    if (!owner || owner.generation !== current.value.generation) return null;
    const time = now();
    if (current.value.expiresAt <= time) return null;
    const expiresAt = Math.min(time + HOUR, current.value.startedAt + 8 * HOUR);
    const value = { ...current.value, expiresAt };
    if (expiresAt <= current.value.expiresAt) return { key, value: current.value, owner };
    if (await kv.setIfVersion(key, value, current.version, { expiresAt })) {
      return { key, value, owner };
    }
  }
  return null;
}

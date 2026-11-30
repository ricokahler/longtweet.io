import type { KeyValueStore } from '../adapters/types';
import { newSecret, sha256Hex } from '../ids';
import type { Passkey } from './passkeys';

export type AdminStore = Pick<KeyValueStore, 'get' | 'set' | 'take' | 'transact'>;

export const ADMIN_KEY = 'admin/owner';
export const MAX_PASSKEYS = 5;
const HOUR = 60 * 60_000;
const RENEW_INTERVAL = 5 * 60_000;

export interface Owner {
  generation: string;
  keys: Passkey[];
}

interface StoredSession {
  id: string;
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
  const value = {
    id: newSecret(),
    generation: owner.generation,
    startedAt: now,
    expiresAt: now + HOUR,
  };
  await kv.set(sessionKey(token), value, { expiresAt: value.expiresAt });
  return { token, value, owner };
}

const sessionKey = (token: string) => `admin-sessions/${sha256Hex(token)}`;

export function sessionTiming(value: StoredSession) {
  return {
    expiresAt: value.expiresAt,
    renewAfter:
      value.expiresAt < value.startedAt + 8 * HOUR ? value.expiresAt - HOUR + RENEW_INTERVAL : null,
  };
}

export async function resolveAdminSession(
  kv: AdminStore,
  token: string | undefined,
  now: () => number,
): Promise<AdminSession | null> {
  if (!isSecret(token)) return null;
  const key = sessionKey(token);
  const value = await kv.get<StoredSession>(key);
  if (!value?.id) return null;
  const owner = await kv.get<Owner>(ADMIN_KEY);
  return owner?.generation === value.generation && value.expiresAt > now()
    ? { key, value, owner }
    : null;
}

export async function renewAdminSession(kv: AdminStore, session: AdminSession, now: number) {
  const { renewAfter, expiresAt } = sessionTiming(session.value);
  if (expiresAt <= now) return null;
  if (renewAfter === null || now < renewAfter) return { value: session.value };
  const token = newSecret();
  const value = {
    ...session.value,
    expiresAt: Math.min(now + HOUR, session.value.startedAt + 8 * HOUR),
  };
  const result = await kv.transact([
    { delete: session.key, ifValue: session.value },
    { put: sessionKey(token), value, expiresAt: value.expiresAt, ifAbsent: true },
  ]);
  return result.ok ? { token, value } : null;
}

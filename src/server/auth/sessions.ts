import type { KeyValueStore } from '../adapters/types';
import { newSecret, sha256Hex, type RandomBytes } from '../ids';
import type {
  SessionRecord,
  SessionResponse,
  UserRecord,
  UserSessionRecord,
} from '../../shared/types';
import { toPublicUser } from '../../shared/types';

// Sessions are opaque bearer tokens. Only their SHA-256 is stored, so a
// leaked table does not leak usable tokens. The browser keeps the token in
// localStorage (no cookies) and sends it in the Authorization header.

export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export const sessionKey = (tokenHash: string) => `sessions/${tokenHash}`;
export const userSessionKey = (userId: string, tokenHash: string) =>
  `user-sessions/${userId}/${tokenHash}`;
export const userSessionsPrefix = (userId: string) => `user-sessions/${userId}/`;

export interface SessionDeps {
  kv: KeyValueStore;
  now: () => number;
  random?: RandomBytes;
  ttlMs?: number;
}

export async function createSession(deps: SessionDeps, user: UserRecord): Promise<SessionResponse> {
  const token = newSecret(deps.random);
  const hash = sha256Hex(token);
  const expiresAtMs = deps.now() + (deps.ttlMs ?? SESSION_TTL_MS);
  const expiresAt = new Date(expiresAtMs).toISOString();
  await deps.kv.set<SessionRecord>(
    sessionKey(hash),
    { userId: user.id, expiresAt },
    { expiresAt: expiresAtMs },
  );
  await deps.kv.set<UserSessionRecord>(
    userSessionKey(user.id, hash),
    { expiresAt },
    { expiresAt: expiresAtMs },
  );
  return { token, expiresAt, user: toPublicUser(user) };
}

export interface ResolvedSession {
  user: UserRecord;
  tokenHash: string;
}

export function bearerToken(header: string | undefined | null): string | null {
  if (!header) return null;
  const match = /^Bearer\s+([A-Za-z0-9_-]{20,200})\s*$/i.exec(header);
  return match?.[1] ?? null;
}

export async function resolveSession(
  deps: SessionDeps,
  token: string,
): Promise<ResolvedSession | null> {
  const tokenHash = sha256Hex(token);
  const session = await deps.kv.get<SessionRecord>(sessionKey(tokenHash));
  if (!session) return null;
  if (Date.parse(session.expiresAt) <= deps.now()) {
    await revokeSession(deps, session.userId, tokenHash);
    return null;
  }
  const user = await deps.kv.get<UserRecord>(`users/${session.userId}`);
  if (!user) {
    await revokeSession(deps, session.userId, tokenHash);
    return null;
  }
  return { user, tokenHash };
}

export async function revokeSession(
  deps: Pick<SessionDeps, 'kv'>,
  userId: string,
  tokenHash: string,
): Promise<void> {
  await deps.kv.delete(sessionKey(tokenHash));
  await deps.kv.delete(userSessionKey(userId, tokenHash));
}

/**
 * Revokes up to `limit` of a user's sessions. True when none are left
 * afterwards, false when there may be more.
 */
export async function revokeSessions(
  deps: Pick<SessionDeps, 'kv'>,
  userId: string,
  limit: number,
): Promise<boolean> {
  const prefix = userSessionsPrefix(userId);
  const page = await deps.kv.listPage(prefix, { limit });
  for (const key of page.keys) await revokeSession(deps, userId, key.slice(prefix.length));
  return page.next === null;
}

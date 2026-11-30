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
//
// A session belongs to one generation of an account: the user record's
// createdAt, stored in the session. It is created in one transaction with
// the condition that the user record is still exactly the one the sign-in
// read (same generation, not being deleted), and every request checks the
// generation again. So a sign-in that finishes late, after the account was
// deleted and maybe created again under the same X user id, gets nothing.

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

/** The account the sign-in was for is gone or being deleted; no session was made. */
export class SessionRefusedError extends Error {
  constructor() {
    super('That account is being deleted or no longer exists');
    this.name = 'SessionRefusedError';
  }
}

const CREATE_ATTEMPTS = 5;

/**
 * Creates a session for this generation of the account (user.createdAt).
 * Throws SessionRefusedError when the user record is gone, belongs to
 * another generation, or is being deleted.
 */
export async function createSession(deps: SessionDeps, user: UserRecord): Promise<SessionResponse> {
  const token = newSecret(deps.random);
  const hash = sha256Hex(token);
  const expiresAtMs = deps.now() + (deps.ttlMs ?? SESSION_TTL_MS);
  const expiresAt = new Date(expiresAtMs).toISOString();
  for (let attempt = 0; attempt < CREATE_ATTEMPTS; attempt++) {
    // The record as it is now; the transaction only goes through if it still is.
    const current = await deps.kv.get<UserRecord>(userKey(user.id));
    if (!current || current.createdAt !== user.createdAt || current.status === 'deleting') {
      throw new SessionRefusedError();
    }
    const result = await deps.kv.transact(
      [
        {
          put: sessionKey(hash),
          ifAbsent: true,
          value: {
            userId: user.id,
            userCreatedAt: user.createdAt,
            expiresAt,
          } satisfies SessionRecord,
          expiresAt: expiresAtMs,
        },
        {
          put: userSessionKey(user.id, hash),
          value: { expiresAt } satisfies UserSessionRecord,
          expiresAt: expiresAtMs,
        },
      ],
      [{ key: userKey(user.id), equals: current }],
    );
    if (result.ok) return { token, expiresAt, user: toPublicUser(current) };
    // Only the user record can have changed (another sign-in, a publish):
    // read it again. A token collision is not a thing with 256 random bits.
    if (result.reason === 'op') throw new Error('Session token collision');
  }
  throw new Error('Too much contention on a user record');
}

const userKey = (userId: string) => `users/${userId}`;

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
  const user = await deps.kv.get<UserRecord>(userKey(session.userId));
  // Gone, or another generation of the account under the same user id.
  if (!user || user.createdAt !== session.userCreatedAt) {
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

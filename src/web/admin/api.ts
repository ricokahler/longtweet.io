import type {
  AuthenticationResponseJSON,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
  RegistrationResponseJSON,
} from '@simplewebauthn/browser';

export class AdminApiError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

export interface SessionInfo {
  count: number;
  limit: number;
  expiresAt: number;
  renewAfter: number | null;
}

export interface ClientSession {
  expired: () => void;
  renew: (onWake?: () => void) => Promise<void>;
  recheck: () => Promise<void>;
}

type Ceremony<T> = { id: string; options: T };
type AuthOptions = Ceremony<PublicKeyCredentialRequestOptionsJSON>;
type RegOptions = Ceremony<PublicKeyCredentialCreationOptionsJSON>;

export async function request<T>(
  path: string,
  session?: ClientSession,
  body?: object,
  onWake?: () => void,
): Promise<T> {
  if (path !== 'admin/sign-out') await session?.renew(onWake);
  const retryable = body === undefined || path.endsWith('/options');
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(`/api/${path}`, {
      method: body ? 'POST' : 'GET',
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store',
      credentials: 'same-origin',
    });
    if (!response.ok) {
      const error = (await response.json().catch(() => null)) as { error?: string } | null;
      const code = error?.error ?? 'internal';
      if (code === 'database_waking' && retryable && attempt < 10) {
        onWake?.();
        await new Promise((resolve) => window.setTimeout(resolve, 2_000));
        continue;
      }
      if (code === 'unauthorized') session?.expired();
      throw new AdminApiError(code);
    }
    return response.status === 204 ? (undefined as T) : ((await response.json()) as T);
  }
}

export function withSessionLock<T>(run: () => Promise<T>): Promise<T> {
  return navigator.locks ? navigator.locks.request('longtweet-admin-session', run) : run();
}

export const sessionInfo = (onWake?: () => void) =>
  request<SessionInfo>('admin/session', undefined, undefined, onWake);

export function clientSession(
  initial: SessionInfo,
  expired: () => void,
  extend: (at: number) => void,
): ClientSession {
  let current = initial;
  let pending: Promise<void> | undefined;
  const refresh = (renew: boolean, onWake?: () => void) =>
    (pending ??= withSessionLock(async () => {
      try {
        current = await sessionInfo(onWake);
        if (renew && current.renewAfter !== null && Date.now() >= current.renewAfter) {
          current = await request<SessionInfo>('admin/session/renew', undefined, {});
        }
        extend(current.expiresAt);
      } catch (error) {
        if (error instanceof AdminApiError && error.code === 'unauthorized') expired();
        else throw error;
      }
    }).finally(() => {
      pending = undefined;
    }));
  return {
    expired,
    renew: (onWake) =>
      current.renewAfter !== null && Date.now() >= current.renewAfter
        ? refresh(true, onWake)
        : Promise.resolve(),
    recheck: () => refresh(false),
  };
}

export const signInOptions = (onWake: () => void) =>
  request<AuthOptions>('admin-auth/sign-in/options', undefined, {}, onWake);
export const verifySignIn = (id: string, response: AuthenticationResponseJSON) =>
  request<SessionInfo>('admin-auth/sign-in/verify', undefined, { id, response });
export const enrollOptions = (token: string, onWake: () => void) =>
  request<RegOptions>('admin-auth/enroll/options', undefined, { token }, onWake);
export const verifyEnrollment = (id: string, token: string, response: RegistrationResponseJSON) =>
  request<{ ok: true }>('admin-auth/enroll/verify', undefined, { id, token, response });
export const passkeyOptions = (session: ClientSession) =>
  request<AuthOptions>('admin/passkeys/options', session, {});
export const authorizePasskey = (
  session: ClientSession,
  id: string,
  response: AuthenticationResponseJSON,
) => request<RegOptions>('admin/passkeys/authorize', session, { id, response });
export const verifyPasskey = (
  session: ClientSession,
  id: string,
  response: RegistrationResponseJSON,
) => request<{ count: number }>('admin/passkeys/verify', session, { id, response });

export function actionError(error: unknown, fallback: string) {
  if (
    error instanceof AdminApiError &&
    (error.code === 'database_waking' || error.code === 'database_unavailable')
  ) {
    return 'The owner database is temporarily unavailable. Try again in a moment.';
  }
  if (error instanceof AdminApiError && error.code === 'rate_limited') {
    return 'Too many attempts. Wait a few minutes before trying again.';
  }
  if (error instanceof Error && error.name === 'NotAllowedError') {
    return 'The passkey prompt was dismissed or timed out. Try again.';
  }
  return fallback;
}

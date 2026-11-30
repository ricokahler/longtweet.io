import type {
  ExportPartResponse,
  PostSummary,
  PublicConfig,
  PublicUser,
  SessionResponse,
} from '../../shared/types';
import type { MessageKey } from '../../shared/i18n';

// Same-origin JSON API client. The session token goes in the Authorization
// header; there are no cookies.

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string) {
    super(code);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }

  /** The catalog key for this error's message. */
  get messageKey(): MessageKey {
    const key = `errors.${this.code}`;
    return (KNOWN_ERRORS.has(key) ? key : 'errors.internal') as MessageKey;
  }
}

const KNOWN_ERRORS = new Set([
  'errors.bad_request',
  'errors.unauthorized',
  'errors.not_found',
  'errors.invalid_handle',
  'errors.invalid_password',
  'errors.handle_taken',
  'errors.invalid_credentials',
  'errors.signups_closed',
  'errors.rate_limited',
  'errors.title_too_long',
  'errors.markdown_empty',
  'errors.markdown_too_long',
  'errors.invalid_lang',
  'errors.x_disabled',
  'errors.x_failed',
  'errors.payload_too_large',
  'errors.internal',
  'errors.network',
  'errors.account_deleting',
  'errors.forbidden',
  'errors.account_switched',
  'errors.maintenance',
]);

type TokenGetter = () => string | null;
type UserIdGetter = () => string | null;
/** Called with the token the server refused, so only that session is dropped. */
type UnauthorizedHandler = (token: string) => void;

let getToken: TokenGetter = () => null;
let getUserId: UserIdGetter = () => null;
let onUnauthorized: UnauthorizedHandler = () => undefined;

export function configureApi(options: {
  getToken: TokenGetter;
  getUserId: UserIdGetter;
  onUnauthorized: UnauthorizedHandler;
}) {
  getToken = options.getToken;
  getUserId = options.getUserId;
  onUnauthorized = options.onUnauthorized;
}

/**
 * The session an action was confirmed with. Every request of a write that
 * takes more than one request (account deletion asks again until the
 * server is done) is sent with this token, never with whatever session the
 * tab has by then.
 */
export interface PinnedSession {
  token: string;
  userId: string;
}

/**
 * True while this tab is still on the session an action started with. Check
 * it after every answer, before acting on it: a download, a navigation or a
 * message for one account must never reach a tab that has moved on.
 */
export function isPinned(pin: PinnedSession): boolean {
  return getToken() === pin.token && getUserId() === pin.userId;
}

/** Stops an action when this tab is no longer on the session it started with. */
export function stillPinned(pin: PinnedSession): void {
  if (!isPinned(pin)) throw new ApiError(0, 'account_switched');
}

/** Waits `ms`, but stops at once (and says why) if the account changes meanwhile. */
async function waitPinned(pin: PinnedSession, ms: number): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    stillPinned(pin);
    await new Promise((resolve) => setTimeout(resolve, Math.min(250, until - Date.now())));
  }
  stillPinned(pin);
}

interface RequestOptions {
  body?: unknown;
  signal?: AbortSignal;
  /** Send with this session's token instead of the tab's current one. */
  token?: string;
  /** False when a 401 is expected and must not sign the tab out by itself. */
  signOutOn401?: boolean;
}

/** Thrown instead of an ApiError when the caller aborted the request. */
export function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

async function request(
  method: string,
  path: string,
  { body, signal, token = getToken() ?? undefined, signOutOn401 = true }: RequestOptions = {},
): Promise<Response> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let response: Response;
  try {
    response = await fetch(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: 'omit',
      signal,
    });
  } catch (error) {
    if (isAbortError(error)) throw error;
    throw new ApiError(0, 'network');
  }
  if (!response.ok) {
    let code = response.status === 404 ? 'not_found' : 'internal';
    try {
      const data = (await response.json()) as { error?: unknown };
      if (typeof data.error === 'string') code = data.error;
    } catch {
      // Not JSON (for example an error page from a proxy); keep the status-based code.
    }
    if (response.status === 401) {
      code = path.startsWith('/api/auth/local/sign-in') ? code : 'unauthorized';
      if (token && signOutOn401) onUnauthorized(token);
    }
    if (response.status === 429) code = 'rate_limited';
    if (code === 'account_deleting' && token) onUnauthorized(token);
    throw new ApiError(response.status, code);
  }
  return response;
}

async function json<T>(method: string, path: string, options?: RequestOptions): Promise<T> {
  const response = await request(method, path, options);
  return (await response.json()) as T;
}

export const api = {
  config: () => json<PublicConfig>('GET', '/api/config'),
  signUp: (handle: string, password: string) =>
    json<SessionResponse>('POST', '/api/auth/local/sign-up', { body: { handle, password } }),
  signIn: (handle: string, password: string) =>
    json<SessionResponse>('POST', '/api/auth/local/sign-in', { body: { handle, password } }),
  startX: () =>
    json<{ state: string; authorizeUrl: string }>('POST', '/api/auth/x/start', { body: {} }),
  finishX: (state: string, oauthToken: string, oauthVerifier: string) =>
    json<SessionResponse>('POST', '/api/auth/x/callback', {
      body: { state, oauthToken, oauthVerifier },
    }),
  /** Signs out the session with this token (the one the person clicked Sign out in). */
  signOut: async (token: string) => {
    await request('POST', '/api/auth/sign-out', { token });
  },
  me: () => json<{ user: PublicUser }>('GET', '/api/me'),
  /**
   * Deletes the account. The server does the work in slices and answers 202
   * while there is more (or while a publish is still settling); this waits
   * as told and asks again. Once the first request is accepted the deletion
   * is recorded on the server and gets finished there whatever happens here,
   * so losing the session mid-way, or running out of patience, is not an
   * error.
   *
   * Every request is sent for the account that confirmed (`pin`). If this
   * tab is signed in as another account while it waits to ask again, it
   * stops at once (ApiError "account_switched"); the server finishes the
   * deletion it has recorded. A retry is never sent with the other
   * account's token.
   */
  deleteAccount: async (pin: PinnedSession, onPending?: () => void) => {
    let accepted = false;
    for (let attempt = 0; attempt < 200; attempt++) {
      if (attempt > 0) stillPinned(pin);
      let response: Response;
      try {
        // Once accepted, a 401 means the account is gone: the caller says
        // so and signs the tab out, if the tab is still on this account.
        response = await request('DELETE', '/api/me', {
          token: pin.token,
          signOutOn401: !accepted,
        });
      } catch (error) {
        if (accepted && error instanceof ApiError && error.status === 401) return;
        throw error;
      }
      if (response.status !== 202) return;
      accepted = true;
      onPending?.();
      const body = (await response.json()) as { retryAfterSeconds?: number };
      const seconds = Math.min(Math.max(body.retryAfterSeconds ?? 2, 1), 10);
      await waitPinned(pin, seconds * 1000);
    }
  },
  listPosts: (signal?: AbortSignal) =>
    json<{ posts: PostSummary[] }>('GET', '/api/posts', { signal }),
  createPost: (input: { title: string; markdown: string; lang: string; uiLocale: string }) =>
    json<{ id: string; url: string }>('POST', '/api/posts', { body: input }),
  /** Deletes a post, for the account that confirmed it. */
  deletePost: async (id: string, pin: PinnedSession) => {
    stillPinned(pin);
    await request('DELETE', `/api/posts/${encodeURIComponent(id)}`, { token: pin.token });
  },
  /**
   * One part of the "download all" zip: a short-lived link to it (null when
   * that stretch of the library held nothing) and the cursor for the next
   * part, null after the last. Pass no cursor for the first part.
   */
  exportPart: (locale: string, after: string | null, pin: PinnedSession) => {
    // A download of several parts is one account's posts from start to end.
    stillPinned(pin);
    return json<ExportPartResponse>(
      'GET',
      `/api/me/export?locale=${encodeURIComponent(locale)}${
        after === null ? '' : `&after=${encodeURIComponent(after)}`
      }`,
      { token: pin.token },
    );
  },
};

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
]);

type TokenGetter = () => string | null;
/** Called with the token the server refused, so only that session is dropped. */
type UnauthorizedHandler = (token: string) => void;

let getToken: TokenGetter = () => null;
let onUnauthorized: UnauthorizedHandler = () => undefined;

export function configureApi(options: {
  getToken: TokenGetter;
  onUnauthorized: UnauthorizedHandler;
}) {
  getToken = options.getToken;
  onUnauthorized = options.onUnauthorized;
}

/** Thrown instead of an ApiError when the caller aborted the request. */
export function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

async function request(
  method: string,
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<Response> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  const token = getToken();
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
      if (token) onUnauthorized(token);
    }
    if (response.status === 429) code = 'rate_limited';
    if (code === 'account_deleting' && token) onUnauthorized(token);
    throw new ApiError(response.status, code);
  }
  return response;
}

async function json<T>(
  method: string,
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const response = await request(method, path, body, signal);
  return (await response.json()) as T;
}

export const api = {
  config: () => json<PublicConfig>('GET', '/api/config'),
  signUp: (handle: string, password: string) =>
    json<SessionResponse>('POST', '/api/auth/local/sign-up', { handle, password }),
  signIn: (handle: string, password: string) =>
    json<SessionResponse>('POST', '/api/auth/local/sign-in', { handle, password }),
  startX: () => json<{ state: string; authorizeUrl: string }>('POST', '/api/auth/x/start', {}),
  finishX: (state: string, oauthToken: string, oauthVerifier: string) =>
    json<SessionResponse>('POST', '/api/auth/x/callback', { state, oauthToken, oauthVerifier }),
  signOut: async () => {
    await request('POST', '/api/auth/sign-out');
  },
  me: () => json<{ user: PublicUser }>('GET', '/api/me'),
  /**
   * Deletes the account. The server does the work in slices and answers 202
   * while there is more (or while a publish is still settling); this waits
   * as told and asks again. Once the first request is accepted the deletion
   * is recorded on the server and gets finished there whatever happens here,
   * so losing the session mid-way, or running out of patience, is not an
   * error.
   */
  deleteAccount: async (onPending?: () => void) => {
    let accepted = false;
    for (let attempt = 0; attempt < 200; attempt++) {
      let response: Response;
      try {
        response = await request('DELETE', '/api/me');
      } catch (error) {
        if (accepted && error instanceof ApiError && error.status === 401) return;
        throw error;
      }
      if (response.status !== 202) return;
      accepted = true;
      onPending?.();
      const body = (await response.json()) as { retryAfterSeconds?: number };
      const seconds = Math.min(Math.max(body.retryAfterSeconds ?? 2, 1), 10);
      await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
    }
  },
  listPosts: (signal?: AbortSignal) =>
    json<{ posts: PostSummary[] }>('GET', '/api/posts', undefined, signal),
  createPost: (input: { title: string; markdown: string; lang: string; uiLocale: string }) =>
    json<{ id: string; url: string }>('POST', '/api/posts', input),
  deletePost: async (id: string) => {
    await request('DELETE', `/api/posts/${encodeURIComponent(id)}`);
  },
  /**
   * One part of the "download all" zip: a short-lived link to it (null when
   * that stretch of the library held nothing) and the cursor for the next
   * part, null after the last. Pass no cursor for the first part.
   */
  exportPart: (locale: string, after: string | null) =>
    json<ExportPartResponse>(
      'GET',
      `/api/me/export?locale=${encodeURIComponent(locale)}${
        after === null ? '' : `&after=${encodeURIComponent(after)}`
      }`,
    ),
};

import type { PostSummary, PublicConfig, PublicUser, SessionResponse } from '../../shared/types';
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
  'errors.busy',
]);

type TokenGetter = () => string | null;
type UnauthorizedHandler = () => void;

let getToken: TokenGetter = () => null;
let onUnauthorized: UnauthorizedHandler = () => undefined;

export function configureApi(options: {
  getToken: TokenGetter;
  onUnauthorized: UnauthorizedHandler;
}) {
  getToken = options.getToken;
  onUnauthorized = options.onUnauthorized;
}

async function request(method: string, path: string, body?: unknown): Promise<Response> {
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
    });
  } catch {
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
      if (token) onUnauthorized();
    }
    if (response.status === 429) code = 'rate_limited';
    if (code === 'account_deleting' && token) onUnauthorized();
    throw new ApiError(response.status, code);
  }
  return response;
}

async function json<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await request(method, path, body);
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
   * Deletes the account. The server answers 202 while a publish is still
   * settling; this waits as told and asks again until it is done.
   */
  deleteAccount: async (onPending?: () => void) => {
    for (let attempt = 0; attempt < 20; attempt++) {
      const response = await request('DELETE', '/api/me');
      if (response.status !== 202) return;
      onPending?.();
      const body = (await response.json()) as { retryAfterSeconds?: number };
      const seconds = Math.min(Math.max(body.retryAfterSeconds ?? 2, 1), 10);
      await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
    }
    throw new ApiError(503, 'internal');
  },
  listPosts: () => json<{ posts: PostSummary[] }>('GET', '/api/posts'),
  createPost: (input: { title: string; markdown: string; lang: string; uiLocale: string }) =>
    json<{ id: string; url: string }>('POST', '/api/posts', input),
  deletePost: async (id: string) => {
    await request('DELETE', `/api/posts/${encodeURIComponent(id)}`);
  },
  /**
   * A short-lived link to one part of the "download all" zip (archives can be
   * larger than an API response, so they come in parts).
   */
  exportPart: (locale: string, part: number) =>
    json<{ url: string; expiresAt: string; fileName: string; part: number; parts: number }>(
      'GET',
      `/api/me/export?locale=${encodeURIComponent(locale)}&part=${part}`,
    ),
};

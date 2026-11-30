import { createHmac, randomBytes } from 'node:crypto';

// Sign in with X, OAuth 1.0a, ported from legacy/lambdas/sign-in.ts and
// legacy/lambdas/token.ts:
//   1. request_token (with our callback URL)
//   2. send the browser to X's authenticate page
//   3. X redirects back to /callback with oauth_token and oauth_verifier
//   4. access_token exchanges them for the user's token
//   5. verify_credentials, once, to confirm who the user is
// Then the X token and secret are dropped. Unlike the 2020 code, nothing
// from X is stored except the user id and handle, so this service can never
// act on X for anyone.

export const X_API = 'https://api.x.com';
export const REQUEST_TOKEN_URL = `${X_API}/oauth/request_token`;
export const AUTHENTICATE_URL = `${X_API}/oauth/authenticate`;
export const ACCESS_TOKEN_URL = `${X_API}/oauth/access_token`;
export const VERIFY_CREDENTIALS_URL = `${X_API}/1.1/account/verify_credentials.json`;

export interface XConsumer {
  consumerKey: string;
  consumerSecret: string;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class XAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'XAuthError';
  }
}

/** RFC 3986 percent-encoding, as OAuth 1.0a requires. */
export function percentEncode(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

export interface SignatureInput {
  method: string;
  url: string;
  /** All oauth_* params except oauth_signature, plus query and form params. */
  params: Record<string, string>;
  consumerSecret: string;
  tokenSecret?: string;
}

export function signatureBaseString(
  method: string,
  url: string,
  params: Record<string, string>,
): string {
  const normalized = Object.entries(params)
    .map(([k, v]) => [percentEncode(k), percentEncode(v)] as const)
    .sort(([ak, av], [bk, bv]) => (ak === bk ? (av < bv ? -1 : 1) : ak < bk ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  return [method.toUpperCase(), percentEncode(url), percentEncode(normalized)].join('&');
}

export function hmacSha1Signature(input: SignatureInput): string {
  const key = `${percentEncode(input.consumerSecret)}&${percentEncode(input.tokenSecret ?? '')}`;
  return createHmac('sha1', key)
    .update(signatureBaseString(input.method, input.url, input.params))
    .digest('base64');
}

export interface AuthorizationOptions {
  method: string;
  url: string;
  consumer: XConsumer;
  token?: string;
  tokenSecret?: string;
  /** Extra oauth_* params such as oauth_callback or oauth_verifier. */
  oauth?: Record<string, string>;
  /** Query string or form params that are part of the signature. */
  params?: Record<string, string>;
  nonce?: string;
  timestamp?: number;
}

export function authorizationHeader(options: AuthorizationOptions): string {
  const oauth: Record<string, string> = {
    oauth_consumer_key: options.consumer.consumerKey,
    oauth_nonce: options.nonce ?? randomBytes(16).toString('hex'),
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: String(options.timestamp ?? Math.floor(Date.now() / 1000)),
    oauth_version: '1.0',
    ...(options.token ? { oauth_token: options.token } : {}),
    ...options.oauth,
  };
  const signature = hmacSha1Signature({
    method: options.method,
    url: options.url,
    params: { ...oauth, ...options.params },
    consumerSecret: options.consumer.consumerSecret,
    tokenSecret: options.tokenSecret,
  });
  const header = { ...oauth, oauth_signature: signature };
  return (
    'OAuth ' +
    Object.entries(header)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, v]) => `${percentEncode(k)}="${percentEncode(v)}"`)
      .join(', ')
  );
}

const TIMEOUT_MS = 8000;

async function xFetch(fetchImpl: FetchLike, url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetchImpl(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    throw new XAuthError(`Request to X failed: ${new URL(url).pathname}`);
  }
}

export interface RequestToken {
  oauthToken: string;
  oauthTokenSecret: string;
}

export async function getRequestToken(
  fetchImpl: FetchLike,
  consumer: XConsumer,
  callbackUrl: string,
): Promise<RequestToken> {
  const response = await xFetch(fetchImpl, REQUEST_TOKEN_URL, {
    method: 'POST',
    headers: {
      Authorization: authorizationHeader({
        method: 'POST',
        url: REQUEST_TOKEN_URL,
        consumer,
        oauth: { oauth_callback: callbackUrl },
      }),
    },
  });
  if (!response.ok) throw new XAuthError(`request_token failed with ${response.status}`);
  const body = new URLSearchParams(await response.text());
  const oauthToken = body.get('oauth_token');
  const oauthTokenSecret = body.get('oauth_token_secret');
  if (!oauthToken || !oauthTokenSecret || body.get('oauth_callback_confirmed') !== 'true') {
    throw new XAuthError('request_token response was incomplete');
  }
  return { oauthToken, oauthTokenSecret };
}

export function authenticateUrl(oauthToken: string): string {
  return `${AUTHENTICATE_URL}?oauth_token=${encodeURIComponent(oauthToken)}`;
}

export interface XIdentity {
  userId: string;
  handle: string;
}

/**
 * Exchanges the verifier for an access token, checks it once with
 * verify_credentials, and returns only the user's id and handle. The access
 * token and secret never leave this function.
 */
export async function completeSignIn(
  fetchImpl: FetchLike,
  consumer: XConsumer,
  request: RequestToken,
  oauthVerifier: string,
): Promise<XIdentity> {
  const accessResponse = await xFetch(fetchImpl, ACCESS_TOKEN_URL, {
    method: 'POST',
    headers: {
      Authorization: authorizationHeader({
        method: 'POST',
        url: ACCESS_TOKEN_URL,
        consumer,
        token: request.oauthToken,
        tokenSecret: request.oauthTokenSecret,
        oauth: { oauth_verifier: oauthVerifier },
      }),
    },
  });
  if (!accessResponse.ok) throw new XAuthError(`access_token failed with ${accessResponse.status}`);
  const access = new URLSearchParams(await accessResponse.text());
  const token = access.get('oauth_token');
  const tokenSecret = access.get('oauth_token_secret');
  const userId = access.get('user_id');
  if (!token || !tokenSecret || !userId)
    throw new XAuthError('access_token response was incomplete');

  const query = { include_entities: 'false', skip_status: 'true', include_email: 'false' };
  const verifyUrl = `${VERIFY_CREDENTIALS_URL}?${new URLSearchParams(query).toString()}`;
  const verifyResponse = await xFetch(fetchImpl, verifyUrl, {
    method: 'GET',
    headers: {
      Authorization: authorizationHeader({
        method: 'GET',
        url: VERIFY_CREDENTIALS_URL,
        consumer,
        token,
        tokenSecret,
        params: query,
      }),
    },
  });
  if (!verifyResponse.ok) {
    throw new XAuthError(`verify_credentials failed with ${verifyResponse.status}`);
  }
  const profile = (await verifyResponse.json()) as { id_str?: unknown; screen_name?: unknown };
  if (profile.id_str !== userId)
    throw new XAuthError('verify_credentials returned a different user');
  const handle = typeof profile.screen_name === 'string' ? profile.screen_name : '';
  if (!/^[A-Za-z0-9_]{1,50}$/.test(handle) || !/^\d{1,30}$/.test(userId)) {
    throw new XAuthError('X returned an unexpected user id or handle');
  }
  return { userId, handle };
}

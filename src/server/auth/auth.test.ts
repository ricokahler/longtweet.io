import { describe, expect, it, vi } from 'vitest';
import { MemoryKeyValueStore } from '../adapters/memory';
import type { UserRecord } from '../../shared/types';
import { hashPassword, verifyPassword } from './password';
import {
  bearerToken,
  createSession,
  resolveSession,
  revokeSessions,
  SESSION_TTL_MS,
} from './sessions';
import {
  ACCESS_TOKEN_URL,
  authenticateUrl,
  authorizationHeader,
  completeSignIn,
  getRequestToken,
  hmacSha1Signature,
  percentEncode,
  REQUEST_TOKEN_URL,
  VERIFY_CREDENTIALS_URL,
  XAuthError,
  type FetchLike,
} from './x';

describe('passwords', () => {
  it('hashes with scrypt and a random salt, and verifies', async () => {
    const a = await hashPassword('correct horse battery staple');
    const b = await hashPassword('correct horse battery staple');
    expect(a).toMatch(/^scrypt\$16384\$8\$1\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/);
    expect(a).not.toBe(b);
    expect(a).not.toContain('correct horse');
    expect(await verifyPassword('correct horse battery staple', a)).toBe(true);
    expect(await verifyPassword('correct horse battery stapl', a)).toBe(false);
    expect(await verifyPassword('', a)).toBe(false);
  });

  it('rejects malformed stored hashes', async () => {
    expect(await verifyPassword('x', 'plain')).toBe(false);
    expect(await verifyPassword('x', 'md5$abc')).toBe(false);
  });
});

describe('sessions', () => {
  const user: UserRecord = {
    id: 'l-user0000000000001',
    provider: 'local',
    providerId: 'user0000000000001',
    handle: 'rico',
    createdAt: '2026-01-01T00:00:00.000Z',
  };

  async function setup() {
    let now = Date.parse('2026-01-01T00:00:00Z');
    const kv = new MemoryKeyValueStore(() => now);
    await kv.set(`users/${user.id}`, user);
    const deps = { kv, now: () => now };
    return { kv, deps, advance: (ms: number) => (now += ms) };
  }

  it('creates opaque tokens and stores only their hash', async () => {
    const { kv, deps } = await setup();
    const session = await createSession(deps, user);
    expect(session.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(session.user).toEqual({
      id: user.id,
      provider: 'local',
      handle: 'rico',
      createdAt: user.createdAt,
    });
    const keys = await kv.list('sessions/');
    expect(keys).toHaveLength(1);
    expect(keys[0]).not.toContain(session.token);
    expect(await kv.list(`user-sessions/${user.id}/`)).toHaveLength(1);
  });

  it('resolves until expiry, then not', async () => {
    const { deps, advance } = await setup();
    const { token } = await createSession(deps, user);
    expect((await resolveSession(deps, token))?.user.id).toBe(user.id);
    advance(SESSION_TTL_MS - 1);
    expect(await resolveSession(deps, token)).not.toBeNull();
    advance(2);
    expect(await resolveSession(deps, token)).toBeNull();
  });

  it('rejects unknown tokens and revokes all sessions of a user', async () => {
    const { deps } = await setup();
    expect(await resolveSession(deps, 'x'.repeat(43))).toBeNull();
    const one = await createSession(deps, user);
    const two = await createSession(deps, user);
    const three = await createSession(deps, user);
    // A bounded number at a time; the answer says whether any are left.
    expect(await revokeSessions(deps, user.id, 2)).toBe(false);
    const left = await Promise.all(
      [one, two, three].map((session) => resolveSession(deps, session.token)),
    );
    expect(left.filter((session) => session !== null)).toHaveLength(1);
    expect(await revokeSessions(deps, user.id, 2)).toBe(true);
    for (const session of [one, two, three]) {
      expect(await resolveSession(deps, session.token)).toBeNull();
    }
    expect(await revokeSessions(deps, user.id, 2)).toBe(true);
  });

  it('parses bearer tokens strictly', () => {
    expect(bearerToken('Bearer abcdefghijklmnopqrstuvwxyz')).toBe('abcdefghijklmnopqrstuvwxyz');
    expect(bearerToken('bearer abcdefghijklmnopqrstuvwxyz')).toBe('abcdefghijklmnopqrstuvwxyz');
    expect(bearerToken('Basic abc')).toBeNull();
    expect(bearerToken('Bearer short')).toBeNull();
    expect(bearerToken('Bearer has spaces in it ok')).toBeNull();
    expect(bearerToken(undefined)).toBeNull();
  });
});

describe('OAuth 1.0a signing', () => {
  it('percent-encodes per RFC 3986', () => {
    expect(percentEncode("Ladies + Gentlemen!*'()")).toBe(
      'Ladies%20%2B%20Gentlemen%21%2A%27%28%29',
    );
  });

  // The worked example from X's (then Twitter's) "Creating a signature" docs.
  it('matches the documented signature example', () => {
    const signature = hmacSha1Signature({
      method: 'POST',
      url: 'https://api.twitter.com/1.1/statuses/update.json',
      params: {
        status: 'Hello Ladies + Gentlemen, a signed OAuth request!',
        include_entities: 'true',
        oauth_consumer_key: 'xvz1evFS4wEEPTGEFPHBog',
        oauth_nonce: 'kYjzVBB8Y0ZFabxSWbWovY3uYSQ2pTgmZeNu2VS4cg',
        oauth_signature_method: 'HMAC-SHA1',
        oauth_timestamp: '1318622958',
        oauth_token: '370773112-GmHxMAgYyLbNEtIKZeRNFsMKPR9EyMZeS9weJAEb',
        oauth_version: '1.0',
      },
      consumerSecret: 'kAcSOqF21Fu85e7zjz7ZN2U4ZRhfV3WpwPAoE3Z7kBw',
      tokenSecret: 'LswwdoUaIvS8ltyTt5jkRh4J50vUPVVHtR2YPi5kE',
    });
    expect(signature).toBe('hCtSmYh+iHYCEqBWrE7C7hYmtUk=');
  });

  it('builds an Authorization header with every oauth_* field', () => {
    const header = authorizationHeader({
      method: 'POST',
      url: REQUEST_TOKEN_URL,
      consumer: { consumerKey: 'key', consumerSecret: 'secret' },
      oauth: { oauth_callback: 'https://site.example/callback' },
      nonce: 'n',
      timestamp: 1,
    });
    expect(header).toMatch(/^OAuth /);
    for (const field of [
      'oauth_callback="https%3A%2F%2Fsite.example%2Fcallback"',
      'oauth_consumer_key="key"',
      'oauth_nonce="n"',
      'oauth_signature_method="HMAC-SHA1"',
      'oauth_timestamp="1"',
      'oauth_version="1.0"',
      'oauth_signature="',
    ]) {
      expect(header).toContain(field);
    }
  });
});

describe('sign in with X (mocked fetch)', () => {
  const consumer = { consumerKey: 'ck', consumerSecret: 'cs' };

  function xServer(overrides: Partial<Record<'request' | 'access' | 'verify', Response>> = {}) {
    const fetchMock = vi.fn<FetchLike>((input) => {
      const url = input;
      if (url === REQUEST_TOKEN_URL) {
        return Promise.resolve(
          overrides.request ??
            new Response(
              'oauth_token=req-token&oauth_token_secret=req-secret&oauth_callback_confirmed=true',
            ),
        );
      }
      if (url === ACCESS_TOKEN_URL) {
        return Promise.resolve(
          overrides.access ??
            new Response(
              'oauth_token=user-token&oauth_token_secret=user-secret&user_id=987520772&screen_name=rico_kahler',
            ),
        );
      }
      if (url.startsWith(VERIFY_CREDENTIALS_URL)) {
        return Promise.resolve(
          overrides.verify ?? Response.json({ id_str: '987520772', screen_name: 'rico_kahler' }),
        );
      }
      return Promise.reject(new Error(`unexpected ${url}`));
    });
    return fetchMock;
  }

  it('gets a request token with our callback URL', async () => {
    const fetchMock = xServer();
    const token = await getRequestToken(fetchMock, consumer, 'https://site.example/callback');
    expect(token).toEqual({ oauthToken: 'req-token', oauthTokenSecret: 'req-secret' });
    const [, init] = fetchMock.mock.calls[0] ?? [];
    expect(init?.method).toBe('POST');
    expect(String((init?.headers as Record<string, string>).Authorization)).toContain(
      'oauth_callback="https%3A%2F%2Fsite.example%2Fcallback"',
    );
    expect(authenticateUrl('req-token')).toBe(
      'https://api.x.com/oauth/authenticate?oauth_token=req-token',
    );
  });

  it('refuses a request token response without callback confirmation', async () => {
    const fetchMock = xServer({ request: new Response('oauth_token=a&oauth_token_secret=b') });
    await expect(
      getRequestToken(fetchMock, consumer, 'https://x.example/cb'),
    ).rejects.toBeInstanceOf(XAuthError);
  });

  it('exchanges the verifier, verifies credentials once, and returns only id and handle', async () => {
    const fetchMock = xServer();
    const identity = await completeSignIn(
      fetchMock,
      consumer,
      { oauthToken: 'req-token', oauthTokenSecret: 'req-secret' },
      'the-verifier',
    );
    expect(identity).toEqual({ userId: '987520772', handle: 'rico_kahler' });
    expect(Object.keys(identity)).toEqual(['userId', 'handle']);
    const urls = fetchMock.mock.calls.map(([url]) => url);
    expect(urls.filter((u) => u.startsWith(VERIFY_CREDENTIALS_URL))).toHaveLength(1);
    expect(urls).toEqual([
      ACCESS_TOKEN_URL,
      `${VERIFY_CREDENTIALS_URL}?include_entities=false&skip_status=true&include_email=false`,
    ]);
    const accessHeader = String(
      (fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string>).Authorization,
    );
    expect(accessHeader).toContain('oauth_token="req-token"');
    expect(accessHeader).toContain('oauth_verifier="the-verifier"');
    const verifyHeader = String(
      (fetchMock.mock.calls[1]?.[1]?.headers as Record<string, string>).Authorization,
    );
    expect(verifyHeader).toContain('oauth_token="user-token"');
  });

  it('fails when verify_credentials names a different user', async () => {
    const fetchMock = xServer({ verify: Response.json({ id_str: '1', screen_name: 'someone' }) });
    await expect(
      completeSignIn(fetchMock, consumer, { oauthToken: 'a', oauthTokenSecret: 'b' }, 'v'),
    ).rejects.toBeInstanceOf(XAuthError);
  });

  it('fails cleanly when X answers with an error or the network fails', async () => {
    const denied = xServer({ access: new Response('nope', { status: 401 }) });
    await expect(
      completeSignIn(denied, consumer, { oauthToken: 'a', oauthTokenSecret: 'b' }, 'v'),
    ).rejects.toBeInstanceOf(XAuthError);
    const offline: FetchLike = () => Promise.reject(new TypeError('fetch failed'));
    await expect(getRequestToken(offline, consumer, 'https://x.example/cb')).rejects.toBeInstanceOf(
      XAuthError,
    );
  });
});

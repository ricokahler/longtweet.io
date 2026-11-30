// Data model shared by the server, the renderer, scripts and tests.
//
// Key layout (KeyValueStore unless noted):
//   users/{userId}                       UserRecord
//   handles/{provider}:{handleLowercase} HandleRecord
//   sessions/{sha256(token)}             SessionRecord (expires)
//   user-sessions/{userId}/{tokenHash}   UserSessionRecord (expires)
//   posts/{postId}                       PostRecord
//   user-posts/{userId}/{postId}         UserPostRecord
//   x-login-used/{sha256(nonce)}         used X sign-in nonces (expire)
//   BlobStore posts/{postId}             rendered post page (HTML)
//   BlobStore content/{postId}.json      PostContent (JSON)
//
// Post bodies live in the blob store, not in the key-value store, because a
// post can be up to 300,000 characters (up to about 900 kB as UTF-8) and a
// DynamoDB item is capped at 400 kB.

export type Provider = 'local' | 'x';

export interface UserRecord {
  id: string;
  provider: Provider;
  providerId: string;
  handle: string;
  createdAt: string;
  /** Only for local accounts: scrypt hash with a per-user salt. */
  passwordHash?: string;
  /** Set when the account is being deleted. Nothing new can start after that. */
  status?: 'deleting';
  deletingSince?: string;
  /** Publishes in flight: post id to start time. Account deletion waits for them. */
  publishing?: Record<string, string>;
  lastSignInAt?: string;
}

export interface PublicUser {
  id: string;
  provider: Provider;
  handle: string;
  createdAt: string;
}

export interface HandleRecord {
  userId: string;
}

export interface SessionRecord {
  userId: string;
  /**
   * createdAt of the user record the session was made for: the account's
   * generation. A later account under the same user id (signing in with X
   * again after deleting) has another one, so this session does not work
   * for it.
   */
  userCreatedAt: string;
  expiresAt: string;
}

export interface UserSessionRecord {
  expiresAt: string;
}

export type PostSource = 'legacy-2020';

export interface PostRecord {
  id: string;
  authorId: string;
  authorHandle: string;
  provider: Provider;
  title: string;
  /** BCP 47 language tag of the post itself. */
  lang: string;
  /** How `lang` was set: chosen by the author, or detected (migrated posts). */
  langSource?: 'author' | 'detected';
  /** Interface language of the author when publishing; used for page chrome. */
  uiLocale: string;
  createdAt: string;
  /** Plain-text start of the post, for "My posts" and link previews. */
  excerpt: string;
  /** Set for posts migrated from another system. */
  source?: PostSource;
  /** Size of the stored body (content/{id}.json) in bytes; plans export parts. */
  contentBytes?: number;
  /**
   * "publishing" from the claim until the body and page are written, then
   * "live". A publishing post is not listed, exported or deletable by its
   * author. Absent on records written before states existed: those are live.
   */
  state?: 'publishing' | 'live';
  /**
   * createdAt of the author's user record when the post was written. Ties
   * the post to that account, so a later account with the same user id
   * (signing in with X again after deleting) is never mistaken for it.
   */
  authorCreatedAt?: string;
}

export interface PostContent {
  /** Raw Markdown as written. May be empty for migrated posts. */
  markdown: string;
  /**
   * Already sanitized HTML, used by the renderer instead of `markdown` when
   * present. Only for migrated posts whose Markdown was never stored.
   */
  bodyHtml?: string;
}

export interface UserPostRecord {
  /**
   * createdAt of the author's user record: which account (generation) this
   * entry belongs to. Account deletion keeps the entry until the post's
   * page and body are confirmed gone, and never touches another
   * generation's entries.
   */
  authorCreatedAt?: string;
  createdAt: string;
}

export interface PostSummary {
  id: string;
  title: string;
  excerpt: string;
  lang: string;
  createdAt: string;
  url: string;
}

export interface SessionResponse {
  token: string;
  expiresAt: string;
  user: PublicUser;
}

export interface PublicConfig {
  /**
   * Deployment stage, for example "staging". Load tests read it and refuse
   * to run unless it is "staging".
   */
  stage: string;
  siteName: string;
  signIn: {
    local: boolean;
    localSignUp: boolean;
    x: boolean;
  };
  limits: {
    titleMax: number;
    markdownMax: number;
  };
}

export const LIMITS = {
  titleMax: 500,
  markdownMax: 300_000,
  handleMin: 3,
  handleMax: 30,
  passwordMin: 8,
  passwordMax: 256,
} as const;

export function toPublicUser(user: UserRecord): PublicUser {
  return {
    id: user.id,
    provider: user.provider,
    handle: user.handle,
    createdAt: user.createdAt,
  };
}

/** GET /api/me/export: one part of the "download all" archive. */
export interface ExportPartResponse {
  /** 1 for the first part. */
  part: number;
  /** Cursor for the next part (?after=), or null when this was the last. */
  next: string | null;
  /** A short-lived link to this part's zip; null when the part held no posts. */
  url: string | null;
  expiresAt: string | null;
  fileName: string | null;
}

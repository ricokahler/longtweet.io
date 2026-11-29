// API error codes. The web app translates them (errors.<code> in the
// catalogs). There is deliberately no 403: CloudFront turns S3's 403 for a
// missing object into the 404 page, so the API answers 404 when someone
// tries to touch a post that is not theirs.

export const ERROR_CODES = [
  'bad_request',
  'unauthorized',
  'not_found',
  'invalid_handle',
  'invalid_password',
  'handle_taken',
  'invalid_credentials',
  'signups_closed',
  'rate_limited',
  'title_too_long',
  'markdown_empty',
  'markdown_too_long',
  'invalid_lang',
  'x_disabled',
  'x_failed',
  'payload_too_large',
  'internal',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export type ErrorStatus = 400 | 401 | 404 | 409 | 413 | 429 | 500 | 502;

export class ApiError extends Error {
  readonly status: ErrorStatus;
  readonly code: ErrorCode;
  readonly retryAfterSeconds: number | undefined;

  constructor(status: ErrorStatus, code: ErrorCode, retryAfterSeconds?: number) {
    super(code);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

// Target URL parsing and the production guard for the load tests.
//
// Plain JavaScript with no k6 imports, so it runs both inside k6 and in the
// unit tests (load/lib/target.test.ts).

/**
 * Production hosts. A load test against any of these is refused, whatever
 * other settings say. Point the tests at a staging stack instead.
 */
export const BLOCKED_HOSTS = Object.freeze([
  'longtweet.io',
  'www.longtweet.io',
  'api.longtweet.io',
]);

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

/**
 * Parses TARGET_URL and returns { origin, host }.
 * Throws when the URL is missing, malformed, not https (except localhost for
 * a local dev server) or points at production.
 */
export function parseTarget(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new Error(
      'Set TARGET_URL to a staging site, for example: k6 run -e TARGET_URL=https://d1234abcdef.cloudfront.net load/read.js',
    );
  }
  // scheme://host[:port][/path]. No user info, query or fragment: "@" in the
  // authority is how a URL hides its real host, so it is rejected outright.
  const match =
    /^([A-Za-z][A-Za-z0-9+.-]*):\/\/(\[[0-9A-Fa-f:.]+\]|[^/?#:@\s]+)(?::(\d{1,5}))?(\/[^?#\s]*)?$/.exec(
      raw.trim(),
    );
  if (!match) {
    throw new Error(`TARGET_URL is not a plain https URL: ${JSON.stringify(raw)}`);
  }
  const scheme = match[1].toLowerCase();
  // Hosts are case-insensitive and may end with a dot (longtweet.io. is longtweet.io).
  const host = match[2].toLowerCase().replace(/\.+$/, '');
  const port = match[3];

  if (isBlocked(host)) {
    throw new Error(`Refusing to load test ${host}: that is production. Use a staging stack.`);
  }
  const local = LOCAL_HOSTS.includes(host);
  if (scheme !== 'https' && !(scheme === 'http' && local)) {
    throw new Error(
      `TARGET_URL must use https (http is only allowed for localhost), got ${scheme}://`,
    );
  }
  if (port !== undefined && (Number(port) < 1 || Number(port) > 65535)) {
    throw new Error(`TARGET_URL has an invalid port: ${port}`);
  }
  return { origin: `${scheme}://${host}${port ? `:${port}` : ''}`, host };
}

export function isBlocked(host) {
  const normalized = String(host).toLowerCase().replace(/\.+$/, '');
  return BLOCKED_HOSTS.includes(normalized);
}

/** Reads a positive number from an environment value, or returns the default. */
export function positiveNumber(value, fallback, name) {
  if (value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`${name} must be a positive number, got ${JSON.stringify(value)}`);
  }
  return n;
}

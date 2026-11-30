import { describe, expect, it } from 'vitest';
import { BLOCKED_HOSTS, parseTarget, positiveNumber } from './target.js';

describe('load test target guard', () => {
  it.each([
    'https://longtweet.io',
    'https://longtweet.io/',
    'https://LongTweet.IO/abc123XYZ',
    'https://longtweet.io.',
    'https://www.longtweet.io',
    'https://api.longtweet.io',
    'https://api.longtweet.io:443/api/posts',
    'http://longtweet.io',
    '  https://longtweet.io  ',
  ])('refuses production: %s', (url) => {
    expect(() => parseTarget(url)).toThrow(/Refusing to load test/);
  });

  it.each([
    'https://user@longtweet.io',
    'https://staging.example.com@longtweet.io/',
    'https://longtweet.io?x=1',
    'https://longtweet.io#x',
    'longtweet.io',
    '//longtweet.io',
    'https:/longtweet.io',
  ])('refuses URLs that hide or blur the host: %s', (url) => {
    expect(() => parseTarget(url)).toThrow();
  });

  it('requires a target', () => {
    expect(() => parseTarget(undefined)).toThrow(/Set TARGET_URL/);
    expect(() => parseTarget('')).toThrow(/Set TARGET_URL/);
  });

  it('requires https except for a local dev server', () => {
    expect(() => parseTarget('http://d1234abcdef.cloudfront.net')).toThrow(/https/);
    expect(() => parseTarget('ftp://d1234abcdef.cloudfront.net')).toThrow(/https/);
    expect(parseTarget('http://localhost:3000').origin).toBe('http://localhost:3000');
    expect(parseTarget('http://127.0.0.1:8787/').origin).toBe('http://127.0.0.1:8787');
  });

  it('accepts a staging host and normalizes it', () => {
    expect(parseTarget('https://D1234ABCDEF.cloudfront.net/')).toEqual({
      origin: 'https://d1234abcdef.cloudfront.net',
      host: 'd1234abcdef.cloudfront.net',
    });
    expect(parseTarget('https://staging.longtweet.io').host).toBe('staging.longtweet.io');
  });

  it('blocks exactly the production hosts', () => {
    expect([...BLOCKED_HOSTS].sort()).toEqual([
      'api.longtweet.io',
      'longtweet.io',
      'www.longtweet.io',
    ]);
  });

  it('reads positive numbers from settings', () => {
    expect(positiveNumber(undefined, 300, 'PEAK_RPS')).toBe(300);
    expect(positiveNumber('50', 300, 'PEAK_RPS')).toBe(50);
    expect(() => positiveNumber('-1', 300, 'PEAK_RPS')).toThrow(/PEAK_RPS/);
    expect(() => positiveNumber('lots', 300, 'PEAK_RPS')).toThrow(/PEAK_RPS/);
  });
});

import { describe, expect, it } from 'vitest';
import { deriveSealingKey, seal, unseal } from './sealed';

describe('sealed client state', () => {
  const key = deriveSealingKey('a secret from Secrets Manager', 'x-login-state');

  it('round-trips a payload and hides its contents', () => {
    const token = seal(key, 'x-login', { s: 'request-token-secret', n: 'nonce' });
    expect(token).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(Buffer.from(token, 'base64url').toString('latin1')).not.toContain('request-token');
    expect(unseal(key, 'x-login', token)).toEqual({ s: 'request-token-secret', n: 'nonce' });
  });

  it('uses a fresh IV every time', () => {
    expect(seal(key, 'x-login', { a: 1 })).not.toBe(seal(key, 'x-login', { a: 1 }));
  });

  it('refuses tampering, another purpose, another key and junk', () => {
    const token = seal(key, 'x-login', { a: 1 });
    const bytes = Buffer.from(token, 'base64url');
    for (const index of [0, 12, bytes.length - 1]) {
      const copy = Buffer.from(bytes);
      copy[index] = (copy[index] ?? 0) ^ 0x01;
      expect(unseal(key, 'x-login', copy.toString('base64url')), String(index)).toBeNull();
    }
    expect(unseal(key, 'something-else', token)).toBeNull();
    expect(
      unseal(deriveSealingKey('another secret', 'x-login-state'), 'x-login', token),
    ).toBeNull();
    expect(
      unseal(deriveSealingKey('a secret from Secrets Manager', 'other'), 'x-login', token),
    ).toBeNull();
    expect(unseal(key, 'x-login', '')).toBeNull();
    expect(unseal(key, 'x-login', 'not base64 at all!')).toBeNull();
    expect(unseal(key, 'x-login', token.slice(0, 20))).toBeNull();
  });
});

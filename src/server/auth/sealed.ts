import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

// Sealed client state: a small JSON payload encrypted and authenticated with
// AES-256-GCM, handed to the browser and given back later. The X sign-in
// uses it to carry the OAuth request token and its secret through the X
// redirect, so that secret is never written to the database (or its backups).
//
// Format: base64url(iv[12] | ciphertext | tag[16]), with associated data that
// names the purpose, so a token sealed for one use cannot be replayed as
// another.

const IV_BYTES = 12;
const TAG_BYTES = 16;

/** A 32-byte key derived from a secret string (from Secrets Manager on AWS). */
export function deriveSealingKey(secret: string, purpose: string): Uint8Array {
  return new Uint8Array(hkdfSync('sha256', secret, new Uint8Array(), `longtweet ${purpose}`, 32));
}

export function seal(key: Uint8Array, purpose: string, payload: unknown): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(purpose));
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(payload), 'utf8'),
    cipher.final(),
  ]);
  return Buffer.concat([iv, ciphertext, cipher.getAuthTag()]).toString('base64url');
}

/** The payload, or null when the token was tampered with, sealed for another purpose, or malformed. */
export function unseal<T>(key: Uint8Array, purpose: string, token: string): T | null {
  try {
    const raw = Buffer.from(token, 'base64url');
    if (raw.length < IV_BYTES + TAG_BYTES + 1) return null;
    const iv = raw.subarray(0, IV_BYTES);
    const tag = raw.subarray(raw.length - TAG_BYTES);
    const ciphertext = raw.subarray(IV_BYTES, raw.length - TAG_BYTES);
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(Buffer.from(purpose));
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    return JSON.parse(plain) as T;
  } catch {
    return null;
  }
}

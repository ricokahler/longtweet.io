import { createHash, randomBytes } from 'node:crypto';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';

export type RandomBytes = (size: number) => Uint8Array;

export const defaultRandomBytes: RandomBytes = (size) => randomBytes(size);

/** Random id from [A-Za-z0-9_-]. 64 symbols, so each byte maps without bias. */
export function randomId(length: number, random: RandomBytes = defaultRandomBytes): string {
  const bytes = random(length);
  let id = '';
  for (let i = 0; i < length; i++) id += ALPHABET.charAt((bytes[i] ?? 0) & 63);
  return id;
}

export const POST_ID_LENGTH = 9;

export function newPostId(random?: RandomBytes): string {
  return randomId(POST_ID_LENGTH, random);
}

/** Session tokens and login states: 256 random bits, base64url. */
export function newSecret(random: RandomBytes = defaultRandomBytes): string {
  return Buffer.from(random(32)).toString('base64url');
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

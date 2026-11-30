import { describe, expect, it } from 'vitest';
import { displayHandle, safeNext } from './hooks';

const origin = 'https://longtweet.example';

describe('safeNext', () => {
  it('keeps paths on this site, without ?lang', () => {
    expect(safeNext('/posts', origin)).toBe('/posts');
    expect(safeNext('/compose?lang=es', origin)).toBe('/compose');
    expect(safeNext('/sign-in?next=%2Fposts&lang=fr#x', origin)).toBe('/sign-in?next=%2Fposts#x');
  });

  it.each([
    undefined,
    '',
    'https://evil.example/',
    '//evil.example/',
    '/\\evil.example/',
    '/\t/evil.example/',
    '/\n/evil.example/',
    'javascript:alert(1)',
  ])('sends %j to the compose page instead', (value) => {
    expect(safeNext(value, origin)).toBe('/compose');
  });
});

describe('displayHandle', () => {
  it('shows @handle for X and the plain username for local accounts', () => {
    expect(displayHandle({ provider: 'x', handle: 'ricokahler' })).toBe('@ricokahler');
    expect(displayHandle({ provider: 'local', handle: 'rico' })).toBe('rico');
  });
});

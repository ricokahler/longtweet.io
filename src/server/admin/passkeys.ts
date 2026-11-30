import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';

export interface Passkey {
  id: string;
  publicKey: string;
  counter: number;
  transports?: string[];
}

export function authenticationOptions(rpID: string) {
  return generateAuthenticationOptions({ rpID, userVerification: 'required' });
}

export function registrationOptions(rpID: string, userId: string, keys: Passkey[]) {
  return generateRegistrationOptions({
    rpID,
    rpName: 'Long Tweet',
    userID: Buffer.from(userId, 'base64url'),
    userName: 'Long Tweet owner',
    attestationType: 'none',
    authenticatorSelection: { userVerification: 'required', residentKey: 'required' },
    excludeCredentials: keys.map(({ id, transports }) => ({ id, transports })),
  });
}

export async function authenticate(
  response: AuthenticationResponseJSON,
  expectedChallenge: string,
  expectedOrigin: string,
  expectedRPID: string,
  key: Passkey,
): Promise<number | null> {
  try {
    const result = await verifyAuthenticationResponse({
      response,
      expectedChallenge,
      expectedOrigin,
      expectedRPID,
      requireUserVerification: true,
      credential: { ...key, publicKey: Buffer.from(key.publicKey, 'base64url') },
    });
    return result.verified ? result.authenticationInfo.newCounter : null;
  } catch {
    return null;
  }
}

export async function register(
  response: RegistrationResponseJSON,
  expectedChallenge: string,
  expectedOrigin: string,
  expectedRPID: string,
): Promise<Passkey | null> {
  try {
    const result = await verifyRegistrationResponse({
      response,
      expectedChallenge,
      expectedOrigin,
      expectedRPID,
      requireUserVerification: true,
    });
    if (!result.verified) return null;
    const { credential } = result.registrationInfo;
    return { ...credential, publicKey: Buffer.from(credential.publicKey).toString('base64url') };
  } catch {
    return null;
  }
}

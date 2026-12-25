import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';

/**
 * Passkeys as a second factor (ADR 0004), for tenant users (home region) and
 * platform staff (control plane). Thin wrapper over @simplewebauthn/server so
 * both services store credentials the same way.
 */
export interface WebAuthnRelyingParty {
  /** Shown by the authenticator, for example "EduSaaS". */
  name: string;
  /** Registrable domain the credentials are bound to, for example "localhost" or "example.com". */
  id: string;
  /** Allowed page origins, for example ["http://localhost:3000"]. */
  origins: string[];
}

export interface StoredPasskey {
  credentialId: string;
  publicKey: Uint8Array;
  counter: number;
  transports: string[];
}

export type { AuthenticationResponseJSON, RegistrationResponseJSON };

export function passkeyRegistrationOptions(
  rp: WebAuthnRelyingParty,
  user: { id: string; name: string; displayName: string },
  existing: Array<{ credentialId: string; transports: string[] }>,
) {
  return generateRegistrationOptions({
    rpName: rp.name,
    rpID: rp.id,
    userID: new TextEncoder().encode(user.id),
    userName: user.name,
    userDisplayName: user.displayName,
    attestationType: 'none',
    excludeCredentials: existing.map((c) => ({
      id: c.credentialId,
      transports: c.transports as never,
    })),
    authenticatorSelection: { residentKey: 'preferred', userVerification: 'preferred' },
  });
}

export async function verifyPasskeyRegistration(
  rp: WebAuthnRelyingParty,
  response: RegistrationResponseJSON,
  expectedChallenge: string,
): Promise<StoredPasskey | null> {
  const r = await verifyRegistrationResponse({
    response,
    expectedChallenge,
    expectedOrigin: rp.origins,
    expectedRPID: rp.id,
    requireUserVerification: false,
  }).catch(() => null);
  if (!r?.verified) return null;
  const c = r.registrationInfo.credential;
  return {
    credentialId: c.id,
    publicKey: c.publicKey,
    counter: c.counter,
    transports: c.transports ?? [],
  };
}

export function passkeyAuthenticationOptions(
  rp: WebAuthnRelyingParty,
  credentials: Array<{ credentialId: string; transports: string[] }>,
) {
  return generateAuthenticationOptions({
    rpID: rp.id,
    allowCredentials: credentials.map((c) => ({
      id: c.credentialId,
      transports: c.transports as never,
    })),
    userVerification: 'preferred',
  });
}

/** Returns the new signature counter, or null if the response is not valid. */
export async function verifyPasskeyAuthentication(
  rp: WebAuthnRelyingParty,
  response: AuthenticationResponseJSON,
  expectedChallenge: string,
  stored: StoredPasskey,
): Promise<number | null> {
  const r = await verifyAuthenticationResponse({
    response,
    expectedChallenge,
    expectedOrigin: rp.origins,
    expectedRPID: rp.id,
    credential: {
      id: stored.credentialId,
      publicKey: stored.publicKey as never,
      counter: stored.counter,
      transports: stored.transports as never,
    },
    requireUserVerification: false,
  }).catch(() => null);
  return r?.verified ? r.authenticationInfo.newCounter : null;
}

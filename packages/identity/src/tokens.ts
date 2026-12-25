import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

/** Opaque bearer token (sessions, edge sessions, MFA challenges). Only its hash is stored. */
export function generateToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** Numeric one-time code, for example for SMS login. */
export function generateOtp(digits = 6): string {
  return randomInt(0, 10 ** digits)
    .toString()
    .padStart(digits, '0');
}

/** Constant-time string comparison for secrets. */
export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/** Header that service-to-service calls (edge ↔ region) carry. */
export const INTERNAL_TOKEN_HEADER = 'x-internal-token';

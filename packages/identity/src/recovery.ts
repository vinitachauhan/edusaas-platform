import { createHash, randomInt } from 'node:crypto';

/**
 * One-use recovery codes (ADR 0004): ten codes of ten Crockford base32
 * characters (50 bits each), shown once as XXXXX-XXXXX. Typed O, I and L are
 * read as 0, 1 and 1. Stored as SHA-256: they are random and high-entropy, so a slow
 * hash adds nothing.
 */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export const RECOVERY_CODE_COUNT = 10;

export function normalizeRecoveryCode(input: string): string {
  return input.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
}

export function hashRecoveryCode(code: string): string {
  return createHash('sha256')
    .update(`recovery:${normalizeRecoveryCode(code)}`)
    .digest('hex');
}

/** Looks like a recovery code (so the sign-in form can accept either kind of code). */
export function isRecoveryCodeShape(input: string): boolean {
  return /^[0-9A-HJKMNP-TV-Z]{10}$/.test(normalizeRecoveryCode(input));
}

export function generateRecoveryCodes(count = RECOVERY_CODE_COUNT): {
  codes: string[];
  hashes: string[];
} {
  const codes = Array.from({ length: count }, () => {
    let raw = '';
    for (let i = 0; i < 10; i++) raw += ALPHABET[randomInt(32)];
    return `${raw.slice(0, 5)}-${raw.slice(5)}`;
  });
  return { codes, hashes: codes.map(hashRecoveryCode) };
}

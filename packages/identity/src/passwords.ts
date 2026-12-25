import { hash, verify } from '@node-rs/argon2';

// argon2id with OWASP's baseline parameters (19 MiB, 2 iterations).
const ARGON2ID = 2;
const OPTIONS = { algorithm: ARGON2ID, memoryCost: 19_456, timeCost: 2, parallelism: 1 } as const;

const COMMON = new Set([
  'password',
  'password1',
  'password123',
  '1234567890',
  'qwertyuiop',
  '12345678910',
  'iloveyou12',
  'welcome123',
  'admin12345',
  'letmein123',
  'school1234',
  'teacher123',
  'principal1',
]);

/** Returns a reason the password is unacceptable, or null if it is fine. */
export function passwordProblem(password: string): string | null {
  if (password.length < 10) return 'Use at least 10 characters';
  if (password.length > 128) return 'Use at most 128 characters';
  if (COMMON.has(password.toLowerCase())) return 'This password is too common';
  if (/^(.)\1+$/.test(password)) return 'Do not repeat a single character';
  return null;
}

export function hashPassword(password: string): Promise<string> {
  // The const enum in the typings cannot be imported under isolatedModules; 2 = Argon2id.
  return hash(password, OPTIONS as unknown as Parameters<typeof hash>[1]);
}

let dummyHash: Promise<string> | undefined;

/**
 * Verifies a password. With no stored hash it still runs one verification, so
 * response time does not reveal whether an account or password exists.
 */
export async function verifyPassword(
  storedHash: string | null | undefined,
  password: string,
): Promise<boolean> {
  if (!storedHash) {
    dummyHash ??= hashPassword('dummy-password-for-timing');
    await verify(await dummyHash, password).catch(() => false);
    return false;
  }
  return verify(storedHash, password).catch(() => false);
}

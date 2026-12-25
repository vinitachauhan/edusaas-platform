import { createHmac, timingSafeEqual } from 'node:crypto';

const PREFIX = 'EDS1';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const mac = (secret: Buffer, studentId: string) =>
  createHmac('sha256', secret).update(`${PREFIX}.${studentId}`).digest().subarray(0, 16);

/** The code printed on a student's ID card (ADR 0008 §7): `EDS1.<studentId>.<mac>`. */
export function scanCode(secret: Buffer, studentId: string): string {
  return `${PREFIX}.${studentId}.${mac(secret, studentId).toString('base64url')}`;
}

/** The student a scanned code names, or null if it is not one of this organisation's codes. */
export function verifyScanCode(secret: Buffer, code: string): string | null {
  const [prefix, id, sig] = code.trim().split('.');
  if (prefix !== PREFIX || !id || !sig || !UUID.test(id)) return null;
  const given = Buffer.from(sig, 'base64url');
  const want = mac(secret, id);
  return given.length === want.length && timingSafeEqual(given, want) ? id : null;
}

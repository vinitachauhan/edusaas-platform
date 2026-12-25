import { createHmac, timingSafeEqual } from 'node:crypto';
import type { ApiEnv } from '../env';

/**
 * Playback links (ADR 0012 §6). An HLS or DASH manifest names its segments by
 * relative path, so one signed object URL is not enough: the player gets a token for
 * a track's folder, and each file under it is redirected to a short signed URL.
 */
export const MEDIA_LINK_SECONDS = 4 * 3600;
const FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;

export const mediaSecret = (env: ApiEnv) =>
  createHmac('sha256', env.INTERNAL_SERVICE_TOKEN).update('live-media-links').digest();

export function signMediaToken(secret: Buffer, prefix: string, now = Date.now()): string {
  const body = Buffer.from(
    JSON.stringify({ p: prefix, e: Math.floor(now / 1000) + MEDIA_LINK_SECONDS }),
  ).toString('base64url');
  const sig = createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${sig}`;
}

/** The folder a token opens, or null if it is forged or expired. */
export function verifyMediaToken(secret: Buffer, token: string, now = Date.now()): string | null {
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const want = createHmac('sha256', secret).update(body).digest();
  const got = Buffer.from(sig, 'base64url');
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  try {
    const { p, e } = JSON.parse(Buffer.from(body, 'base64url').toString()) as {
      p: string;
      e: number;
    };
    if (typeof p !== 'string' || !p.endsWith('/') || typeof e !== 'number') return null;
    return e * 1000 > now ? p : null;
  } catch {
    return null;
  }
}

export const validMediaFile = (name: string) => FILE.test(name) && !name.includes('..');

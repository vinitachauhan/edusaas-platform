/**
 * Response headers of the two static sites. Production sets the same headers in the
 * CloudFront response headers policies (infra/terraform/modules/control-plane); keep
 * the two in step. The script policy is not here: it is per page (csp.ts).
 */
export type Site = 'web' | 'admin';

const common: Record<string, string> = {
  'strict-transport-security': 'max-age=63072000; includeSubDomains; preload',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'content-security-policy': "frame-ancestors 'none'; object-src 'none'; base-uri 'self'",
};

export const SITE_HEADERS: Record<Site, Record<string, string>> = {
  web: common,
  // The staff console is never indexed by search engines.
  admin: { ...common, 'x-robots-tag': 'noindex, nofollow' },
};

/** Cache-Control by path: the service worker is re-checked on every visit. */
export function cacheControl(uri: string): string {
  if (uri === '/sw.js') return 'no-cache';
  if (uri.startsWith('/_next/static/')) return 'public, max-age=31536000, immutable';
  return 'public, max-age=0, must-revalidate';
}

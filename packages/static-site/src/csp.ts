import { createHash } from 'node:crypto';

/**
 * Script-restricting CSP for statically exported pages (docs/security/findings.md F-03).
 *
 * A static page cannot carry a per-request nonce, so every inline script Next.js wrote
 * into the page is allowed by its SHA-256 hash, in a <meta> policy injected at build
 * time. Scripts from the site itself load under 'self'; nothing else runs: no other
 * origin, no inline script added later by an injection, no eval, no event-handler
 * attributes. The CDN's header policy (frame-ancestors and the rest, which a <meta>
 * cannot express) still applies; a browser enforces both.
 */

const SCRIPT = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
const EXECUTABLE_TYPES = new Set(['', 'text/javascript', 'application/javascript', 'module']);
/** An event-handler attribute inside a tag, e.g. <img onerror=…>: hashes cannot allow those. */
const HANDLER_ATTRIBUTE = /<[a-z][^>]*\son[a-z]+\s*=/i;
const JAVASCRIPT_URL = /\s(?:href|src|action|formaction)\s*=\s*["']?\s*javascript:/i;

export class CspError extends Error {}

const typeOf = (attrs: string) =>
  (/\btype\s*=\s*["']?([^"'\s>]+)/i.exec(attrs)?.[1] ?? '').toLowerCase();

/** The CSP source for each inline script that a browser would run, in page order. */
export function inlineScriptHashes(html: string): string[] {
  const hashes: string[] = [];
  for (const m of html.matchAll(SCRIPT)) {
    const [, attrs = '', body = ''] = m;
    if (/\bsrc\s*=/i.test(attrs) || !EXECUTABLE_TYPES.has(typeOf(attrs)) || body === '') continue;
    const h = `'sha256-${createHash('sha256').update(body, 'utf8').digest('base64')}'`;
    if (!hashes.includes(h)) hashes.push(h);
  }
  return hashes;
}

/** The policy a page gets: its own inline scripts by hash, the site's files, nothing else. */
export function scriptPolicy(hashes: readonly string[]): string {
  return [
    `script-src 'self' ${hashes.join(' ')}`.trim(),
    // hls.js runs its demuxer in a worker made from a blob: URL; sw.js is same-origin.
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
  ].join('; ');
}

/**
 * Returns the page with its CSP <meta> as early in <head> as possible (after the
 * charset declaration, which must stay within the first 1,024 bytes). Throws if the
 * page holds script a hash cannot allow, or already has a policy (a second build).
 */
export function injectCsp(html: string, file = 'page'): string {
  if (/<meta[^>]+http-equiv\s*=\s*["']?content-security-policy/i.test(html))
    throw new CspError(`${file}: already has a Content-Security-Policy meta`);
  if (HANDLER_ATTRIBUTE.test(html.replace(SCRIPT, '')))
    throw new CspError(`${file}: an event-handler attribute (on…=) cannot be allowed by hash`);
  if (JAVASCRIPT_URL.test(html.replace(SCRIPT, '')))
    throw new CspError(`${file}: a javascript: URL cannot be allowed by hash`);
  const meta = `<meta http-equiv="Content-Security-Policy" content="${scriptPolicy(inlineScriptHashes(html))}"/>`;
  const charset = /<meta\s+charset\s*=\s*["']?[\w-]+["']?\s*\/?>/i.exec(html);
  if (charset) {
    const at = charset.index + charset[0].length;
    return html.slice(0, at) + meta + html.slice(at);
  }
  const head = /<head\b[^>]*>/i.exec(html);
  if (!head) throw new CspError(`${file}: no <head>`);
  const at = head.index + head[0].length;
  return html.slice(0, at) + meta + html.slice(at);
}

import type { NextFunction, Request, Response } from 'express';

/**
 * Response headers for every API answer (ADR 0015 section 7, OWASP A05):
 * - no X-Powered-By, so the framework is not advertised;
 * - nosniff, so a JSON or file body is never run as a script or page;
 * - frame-ancestors 'none' and X-Frame-Options, so no answer is framed;
 * - private, no-store by default, so a proxy or shared browser keeps no personal data.
 *   A handler that may be cached (live-class tokens, event streams) sets its own value
 *   later, which replaces this one.
 */
export function httpHardening(_req: Request, res: Response, next: NextFunction): void {
  res.removeHeader('x-powered-by');
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('x-frame-options', 'DENY');
  res.setHeader('content-security-policy', "default-src 'none'; frame-ancestors 'none'");
  res.setHeader('referrer-policy', 'no-referrer');
  res.setHeader('cache-control', 'private, no-store');
  next();
}

/**
 * One JSON line per request (ACCESS_LOG=true), for CloudWatch Logs Insights
 * (docs/runbooks/slow-api.md). The route pattern, never the URL or query string, so
 * nothing a person typed is logged; the tenant id is a pseudonymous UUID.
 */
export function accessLog(req: Request, res: Response, next: NextFunction): void {
  const started = process.hrtime.bigint();
  res.on('finish', () => {
    const ctx = (req as Request & { ctx?: { tenant?: { tenantId?: string } } }).ctx;
    const route = (req.route as { path?: string } | undefined)?.path ?? null;
    process.stdout.write(
      `${JSON.stringify({
        t: 'req',
        method: req.method,
        route,
        status: res.statusCode,
        ms: Math.round(Number(process.hrtime.bigint() - started) / 1e6),
        tenantId: ctx?.tenant?.tenantId ?? null,
        apiKey: req.header('authorization')?.startsWith('Bearer eak_') ?? false,
      })}\n`,
    );
  });
  next();
}

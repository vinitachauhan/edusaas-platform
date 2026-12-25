import { type ArgumentsHost, Catch, HttpException } from '@nestjs/common';
import * as Sentry from '@sentry/node';
import { z } from '@edusaas/config';
import { AppError, AppExceptionFilter } from '../common/errors';
import type { ContextRequest } from '../common/request-context';
import type { ApiEnv } from '../env';

/**
 * Drops everything that could carry personal data before an event leaves the region:
 * request bodies, headers, cookies, query strings and user fields. The organisation id
 * and region stay as tags, so the support desk can list an organisation's recent errors.
 */
export function scrubEvent<E extends Sentry.ErrorEvent>(event: E): E {
  if (event.request) {
    delete event.request.data;
    delete event.request.headers;
    delete event.request.cookies;
    delete event.request.query_string;
  }
  delete event.user;
  delete event.breadcrumbs;
  return event;
}

let enabled = false;

/** Starts Sentry when SENTRY_DSN is set; otherwise errors are only logged. */
export function initErrorReporting(env: ApiEnv) {
  if (!env.SENTRY_DSN || enabled) return enabled;
  Sentry.init({
    dsn: env.SENTRY_DSN,
    environment: env.APP_ENV,
    // Collect nothing about the person or the request; beforeSend scrubs again in case.
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
    },
    includeServerName: false,
    tracesSampleRate: 0,
    initialScope: { tags: { region: env.REGION } },
    beforeSend: (event) => scrubEvent(event),
  });
  enabled = true;
  return enabled;
}

/** True for errors the person cannot fix: bugs and failures, not validation or permission answers. */
export function isUnexpected(exception: unknown) {
  if (exception instanceof AppError) return exception.status >= 500;
  if (exception instanceof z.ZodError) return false;
  if (exception instanceof HttpException) return exception.getStatus() >= 500;
  return true;
}

/** The shared error responses, plus a Sentry report (tagged with the organisation) for unexpected errors. */
@Catch()
export class RegionExceptionFilter extends AppExceptionFilter {
  override catch(exception: unknown, host: ArgumentsHost) {
    // A write while the organisation is being moved or restored (read-only transaction).
    if ((exception as { code?: unknown } | null)?.code === '25006')
      exception = new AppError(
        503,
        'tenant_maintenance',
        'This organisation is under maintenance for a few minutes. Changes are paused; try again shortly.',
      );
    if (enabled && isUnexpected(exception)) {
      const req = host.switchToHttp().getRequest<Partial<ContextRequest>>();
      Sentry.withScope((scope) => {
        const tenantId = req.ctx?.tenant?.tenantId;
        if (tenantId) scope.setTag('tenant_id', tenantId);
        scope.setTag('route', req.route?.path ?? 'unknown');
        Sentry.captureException(exception);
      });
    }
    super.catch(exception, host);
  }
}

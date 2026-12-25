import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { INTERNAL_TOKEN_HEADER, safeEqual } from '@edusaas/identity';
import { requirePermission } from '@edusaas/permissions';
import { CSRF_HEADER, readCookie, SAFE_METHODS } from '@edusaas/http';
import { AppError, forbidden, notFound, tooManyRequests, unauthorized } from '../common/errors';
import type { ContextRequest } from '../common/request-context';
import { API_ENV, type ApiEnv } from '../env';
import { sessionCookieName, SessionsService } from '../identity/sessions.service';
import { ApiKeyAuthService } from '../api-keys/api-key-auth.service';
import { DeviceAuthService } from '../devices/device-auth.service';
import { RATE_LIMITER, type RateLimiter } from '../infra/rate-limiter';
import { TenantResolver } from '../tenancy/tenant-resolver.service';
import { AuthorizationService } from './authorization.service';
import {
  DEVICE_ALLOWED,
  type InternalCaller,
  IS_INTERNAL,
  IS_PUBLIC,
  NO_API_KEY,
  NO_IMPERSONATION,
  NO_TENANT,
  PERMISSION,
} from './decorators';

/**
 * The request pipeline, in order:
 *   internal token  → for @Internal routes
 *   device          → `Device <key>` on @DeviceAllowed routes only (ADR 0014): the device
 *                     becomes the session and member, with its narrow grants
 *   API key         → `Bearer eak_…` (ADR 0015): Enterprise plans only, one role at one
 *                     scope, rate limited per key; refused on @NoTenant and @NoApiKey routes
 *   session         → bearer token or cookie (CSRF header required for cookie writes)
 *   tenant          → header or subdomain; caller must be an active member (else 404)
 *   MFA             → roles that require it need an MFA-verified session
 *   entitlement     → plan module + subscription state
 *   permission      → held somewhere; scope is checked by the handler on the loaded resource
 */
@Injectable()
export class PipelineGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    @Inject(API_ENV) private readonly env: ApiEnv,
    private readonly sessions: SessionsService,
    private readonly tenants: TenantResolver,
    private readonly authz: AuthorizationService,
    private readonly devices: DeviceAuthService,
    private readonly apiKeys: ApiKeyAuthService,
    @Inject(RATE_LIMITER) private readonly limiter: RateLimiter,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<ContextRequest>();
    req.ctx = { ip: req.ip ?? null, userAgent: req.header('user-agent') ?? null };
    const meta = <T>(key: string) =>
      this.reflector.getAllAndOverride<T>(key, [context.getHandler(), context.getClass()]);

    const internal = meta<InternalCaller | undefined>(IS_INTERNAL);
    if (internal) {
      // Each internal caller has its own secret, so one leaking does not open the other's routes.
      const expected =
        internal === 'control'
          ? this.env.CONTROL_PLANE_SERVICE_TOKEN
          : this.env.INTERNAL_SERVICE_TOKEN;
      const token = req.header(INTERNAL_TOKEN_HEADER) ?? '';
      if (!safeEqual(token, expected)) throw unauthorized('Internal route');
      return true;
    }
    if (meta<boolean>(IS_PUBLIC)) return true;

    const deviceKey = req.header('authorization')?.match(/^Device (.+)$/i)?.[1];
    if (deviceKey) {
      if (!meta<boolean>(DEVICE_ALLOWED)) throw unauthorized();
      const tenant = await this.tenants.resolve(req);
      if (!tenant)
        throw new AppError(400, 'tenant_required', 'Devices must send the X-Tenant-Id header');
      const found = await this.devices.authenticate(tenant, deviceKey);
      if (!found) throw unauthorized('Device');
      req.ctx.tenant = tenant;
      req.ctx.session = found.session;
      req.ctx.member = found.member;
      this.checkPermission(req, meta<string>(PERMISSION));
      return true;
    }

    const apiKey = req.header('authorization')?.match(/^Bearer (eak_\S+)$/i)?.[1];
    if (apiKey) {
      if (meta<boolean>(NO_TENANT) || meta<boolean>(NO_API_KEY))
        throw new AppError(403, 'not_for_api_keys', 'This route is not available to API keys');
      const tenant = await this.tenants.resolve(req);
      if (!tenant)
        throw new AppError(400, 'tenant_required', 'API keys must send the X-Tenant-Id header');
      req.ctx.tenant = tenant;
      this.authz.requireFeature(req.ctx, 'api_access');
      const found = await this.apiKeys.authenticate(tenant, apiKey, req.ctx.ip);
      if ('refused' in found) {
        if (found.refused === 'ip_not_allowed')
          throw new AppError(403, 'ip_not_allowed', 'This key is not allowed from this address');
        if (found.refused === 'expired')
          throw new AppError(401, 'api_key_expired', 'This API key has expired');
        throw unauthorized('API key');
      }
      const limit = await this.limiter.hit(
        `apikey:${found.session.apiKey!.id}`,
        this.env.API_KEY_RATE_PER_MINUTE,
        60,
      );
      if (!limit.allowed) throw tooManyRequests(limit.retryAfterSeconds);
      req.ctx.session = found.session;
      req.ctx.member = found.member;
      this.checkPermission(req, meta<string>(PERMISSION));
      return true;
    }

    const bearer = req.header('authorization')?.match(/^Bearer (.+)$/i)?.[1];
    const cookie = bearer
      ? undefined
      : readCookie(req.header('cookie'), sessionCookieName(this.env.REGION));
    const token = bearer ?? cookie;
    const session = token ? await this.sessions.authenticate(token, !bearer) : null;
    if (!session) throw unauthorized();
    if (session.viaCookie && !SAFE_METHODS.has(req.method) && req.header(CSRF_HEADER) !== '1') {
      throw new AppError(403, 'csrf', `Missing ${CSRF_HEADER} header`);
    }
    req.ctx.session = session;

    if (session.impersonation && meta<boolean>(NO_IMPERSONATION)) {
      throw new AppError(
        403,
        'not_during_impersonation',
        'Not available while impersonating a user',
      );
    }
    if (meta<boolean>(NO_TENANT)) return true;

    const tenant = await this.tenants.resolve(req);
    if (!tenant)
      throw new AppError(
        400,
        'tenant_required',
        'Choose an organisation (X-Tenant-Id header or subdomain)',
      );
    req.ctx.tenant = tenant;
    // An impersonation session exists for one tenant only; others do not exist for it.
    if (session.impersonation && session.impersonation.tenantId !== tenant.tenantId)
      throw notFound();

    const member = await this.authz.loadMember(tenant, session);
    // Not a member: answer as if the organisation's data does not exist.
    if (!member) throw notFound();
    req.ctx.member = member;

    if (member.requiresMfa && !session.mfaSatisfied) {
      throw new AppError(
        403,
        'mfa_required',
        'Your role requires two-step verification. Set it up or sign in with it.',
      );
    }

    this.checkPermission(req, meta<string>(PERMISSION));
    return true;
  }

  /** Entitlement (plan module, subscription state), then the permission held somewhere. */
  private checkPermission(req: ContextRequest, permission: string | undefined) {
    if (!permission) return;
    const def = requirePermission(permission);
    // The draft: support staff cannot export tenant data, even while acting as a user.
    if (req.ctx.session?.impersonation && def.action === 'export') {
      throw new AppError(
        403,
        'not_during_impersonation',
        'Exports are not available while impersonating a user',
      );
    }
    this.authz.checkEntitlement(req.ctx.tenant!, permission);
    if (!this.authz.holdsAnywhere(req.ctx, permission)) throw forbidden();
  }
}

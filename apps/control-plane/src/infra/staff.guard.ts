import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import {
  AppError,
  CSRF_HEADER,
  forbidden,
  readCookie,
  SAFE_METHODS,
  unauthorized,
} from '@edusaas/http';
import { hasSecondFactor, INTERNAL_TOKEN_HEADER, safeEqual } from '@edusaas/identity';
import { StaffSessions } from '../auth/staff-sessions.service';
import { CONTROL_ENV, type ControlEnv } from '../env';
import { ENROLLMENT_OK, IS_INTERNAL, IS_PUBLIC, PERMISSIONS } from './decorators';

export const STAFF_COOKIE = 'eds_staff';

export interface StaffContext {
  staffId: string;
  email: string;
  displayName: string;
  status: 'invited' | 'active' | 'disabled';
  sessionId: string;
  amr: string[];
  /** A second factor was used for this session. */
  mfa: boolean;
  permissions: ReadonlySet<string>;
  ip: string | null;
  userAgent: string | null;
}

export type StaffRequest = Request & { staff?: StaffContext; staffToken?: string };

/**
 * Every console request: service token for internal routes, otherwise a staff
 * session (cookie + CSRF header, or bearer), MFA, then the route's platform
 * permission. Permissions are read fresh on every request, so a role change or
 * a disabled account takes effect at once.
 */
@Injectable()
export class StaffGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    @Inject(CONTROL_ENV) private readonly env: ControlEnv,
    private readonly sessions: StaffSessions,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<StaffRequest>();
    const meta = <T>(key: string) =>
      this.reflector.getAllAndOverride<T>(key, [context.getHandler(), context.getClass()]);
    if (meta<boolean>(IS_INTERNAL)) {
      if (!safeEqual(req.header(INTERNAL_TOKEN_HEADER) ?? '', this.env.CONTROL_PLANE_SERVICE_TOKEN))
        throw unauthorized('Internal route');
      return true;
    }
    if (meta<boolean>(IS_PUBLIC)) return true;

    const bearer = req.header('authorization')?.match(/^Bearer (.+)$/i)?.[1];
    const token = bearer ?? readCookie(req.header('cookie'), STAFF_COOKIE);
    if (!token) throw unauthorized();
    if (!bearer && !SAFE_METHODS.has(req.method) && req.header(CSRF_HEADER) !== '1') {
      throw new AppError(403, 'csrf', `Missing ${CSRF_HEADER} header`);
    }
    const s = await this.sessions.authenticate(token);
    if (!s) throw unauthorized();
    const mfa = hasSecondFactor(s.amr);
    req.staff = {
      ...s,
      mfa,
      ip: req.ip ?? null,
      userAgent: req.header('user-agent')?.slice(0, 500) ?? null,
    };
    req.staffToken = token;

    if (!mfa && !meta<boolean>(ENROLLMENT_OK)) {
      throw new AppError(403, 'mfa_enrollment_required', 'Set up two-step verification first');
    }
    const needed = meta<string[] | undefined>(PERMISSIONS);
    if (needed?.length && !needed.some((k) => s.permissions.has(k))) throw forbidden();
    return true;
  }
}

import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { useEdgeSession, type EdgeSession } from '@edusaas/directory';
import { AppError, CSRF_HEADER, readCookie, SAFE_METHODS, unauthorized } from '@edusaas/http';
import { hashToken, INTERNAL_TOKEN_HEADER, safeEqual } from '@edusaas/identity';
import { AUTH_EDGE_ENV, type AuthEdgeEnv } from '../env';
import { IS_INTERNAL, IS_PUBLIC } from './decorators';
import { GLOBAL_DB, type GlobalDb } from './tokens';

export const EDGE_COOKIE = 'eds_edge';
export type EdgeRequest = Request & { edgeSession?: EdgeSession; edgeToken?: string };

@Injectable()
export class EdgeGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    @Inject(AUTH_EDGE_ENV) private readonly env: AuthEdgeEnv,
    @Inject(GLOBAL_DB) private readonly db: GlobalDb,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<EdgeRequest>();
    const meta = (key: string) =>
      this.reflector.getAllAndOverride<boolean>(key, [context.getHandler(), context.getClass()]);
    if (meta(IS_INTERNAL)) {
      if (!safeEqual(req.header(INTERNAL_TOKEN_HEADER) ?? '', this.env.INTERNAL_SERVICE_TOKEN))
        throw unauthorized('Internal route');
      return true;
    }
    if (meta(IS_PUBLIC)) return true;

    const bearer = req.header('authorization')?.match(/^Bearer (.+)$/i)?.[1];
    const token = bearer ?? readCookie(req.header('cookie'), EDGE_COOKIE);
    if (!token) throw unauthorized();
    if (!bearer && !SAFE_METHODS.has(req.method) && req.header(CSRF_HEADER) !== '1') {
      throw new AppError(403, 'csrf', `Missing ${CSRF_HEADER} header`);
    }
    const session = await useEdgeSession(this.db, hashToken(token));
    if (!session) throw unauthorized();
    req.edgeSession = session;
    req.edgeToken = token;
    return true;
  }
}

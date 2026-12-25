import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import type { Grant, Subject } from '@edusaas/permissions';
import type { Request } from 'express';

export interface TenantInfo {
  tenantId: string;
  name: string;
  subdomain: string;
  orgType: 'school' | 'college' | 'coaching' | 'tuition' | 'individual';
  subscriptionState: string;
  enabledModules: string[] | null;
  timezone: string;
  country: string;
  currency: string;
  /** Pushed by the control plane (ADR 0005); null until the first push. */
  planKey: string | null;
  features: string[] | null;
  limits: Record<string, number | null> | null;
  trialEndsAt: Date | null;
  upgradeRequired: boolean;
  /** Tenant overrides of the org type's words (ADR 0007 §1); merge with termsFor(). */
  terminology: Record<string, unknown>;
}

export interface SessionInfo {
  sessionId: string;
  userId: string;
  personId: string;
  amr: string[];
  mfaSatisfied: boolean;
  isHomeRegion: boolean;
  viaCookie: boolean;
  /** Set when a platform staff member is acting as this user (ADR 0004). */
  impersonation?: ImpersonationInfo;
  /** Set when the caller is an attendance terminal or GPS tracker, not a person (ADR 0014). */
  device?: DeviceInfo;
  /** Set when the caller is a tenant's integration using an API key (ADR 0015). */
  apiKey?: ApiKeyInfo;
}

export interface ApiKeyInfo {
  id: string;
  name: string;
}

export interface DeviceInfo {
  id: string;
  name: string;
  kind: 'attendance' | 'gps';
  branchId: string;
  vehicleId: string | null;
}

export interface ImpersonationInfo {
  id: string;
  staffId: string;
  staffName: string;
  ticketRef: string;
  /** The only tenant this session can use. */
  tenantId: string;
  endsAt: Date;
}

export interface MemberInfo {
  membershipId: string;
  grants: Grant[];
  subject: Subject;
  requiresMfa: boolean;
}

/** Everything the pipeline has established about a request. */
export interface RequestContext {
  ip: string | null;
  userAgent: string | null;
  tenant?: TenantInfo;
  session?: SessionInfo;
  member?: MemberInfo;
}

export type ContextRequest = Request & { ctx: RequestContext };

export const Ctx = createParamDecorator(
  (_data: unknown, host: ExecutionContext): RequestContext => {
    return host.switchToHttp().getRequest<ContextRequest>().ctx;
  },
);

export function requireTenant(ctx: RequestContext): TenantInfo {
  if (!ctx.tenant) throw new Error('Route needs a tenant but none was resolved');
  return ctx.tenant;
}

export function requireSession(ctx: RequestContext): SessionInfo {
  if (!ctx.session) throw new Error('Route needs a session but none was established');
  return ctx.session;
}

export function requireMember(ctx: RequestContext): MemberInfo {
  if (!ctx.member) throw new Error('Route needs a tenant member but none was loaded');
  return ctx.member;
}

import { SetMetadata } from '@nestjs/common';

export const IS_PUBLIC = 'eds:public';
export const IS_INTERNAL = 'eds:internal';
export const NO_TENANT = 'eds:no-tenant';
export const PERMISSION = 'eds:permission';
export const NO_IMPERSONATION = 'eds:no-impersonation';
export const DEVICE_ALLOWED = 'eds:device-allowed';
export const NO_API_KEY = 'eds:no-api-key';

/** Which internal caller a route trusts; each has its own secret (ADR 0004). */
export type InternalCaller = 'edge' | 'control';

/** No session needed (health, session exchange). */
export const Public = () => SetMetadata(IS_PUBLIC, true);
/**
 * Service-to-service only, authenticated by that caller's token:
 * 'edge' (auth edge → region, sign-in) or 'control' (control plane → region, console).
 */
export const Internal = (caller: InternalCaller = 'edge') => SetMetadata(IS_INTERNAL, caller);
/** Signed in, but not about any tenant (/v1/me…). */
export const NoTenant = () => SetMetadata(NO_TENANT, true);
/**
 * Tenant route needing this permission somewhere (entitlement + permission checks
 * run before the handler; the handler checks scope once the resource is loaded).
 */
export const RequirePermission = (key: string) => SetMetadata(PERMISSION, key);
/** Refused in an impersonation session: the person's own account settings (ADR 0004). */
export const NotDuringImpersonation = () => SetMetadata(NO_IMPERSONATION, true);
/**
 * Also open to attendance terminals and GPS trackers (`Authorization: Device <key>`).
 * Every other route refuses a device key (ADR 0014 section 1).
 */
export const DeviceAllowed = () => SetMetadata(DEVICE_ALLOWED, true);
/**
 * Refused to API keys, even though they could hold the permission (ADR 0015 section 1):
 * routes that only make sense for a person at a screen, and key management itself.
 * Routes without a tenant (@NoTenant) refuse keys anyway.
 */
export const NoApiKey = () => SetMetadata(NO_API_KEY, true);

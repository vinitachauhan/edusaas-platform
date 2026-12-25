import type { Kysely } from 'kysely';
import type { GlobalDatabase } from '@edusaas/db';

export const CONTROL_DB = Symbol('CONTROL_DB');
export const RATE_LIMITER = Symbol('RATE_LIMITER');
export const SSO_REGISTRY = Symbol('SSO_REGISTRY');
export const IMPERSONATION_SIGNER = Symbol('IMPERSONATION_SIGNER');
export type ControlDb = Kysely<GlobalDatabase>;

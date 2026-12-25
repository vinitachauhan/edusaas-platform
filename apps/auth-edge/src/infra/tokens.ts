import type { Kysely } from 'kysely';

export const GLOBAL_DB = Symbol('GLOBAL_DB');
export const RATE_LIMITER = Symbol('RATE_LIMITER');
export const ASSERTION_SIGNER = Symbol('ASSERTION_SIGNER');
export const SSO_REGISTRY = Symbol('SSO_REGISTRY');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type GlobalDb = Kysely<any>;

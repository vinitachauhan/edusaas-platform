/** Browser-facing URL of the auth edge (inlined at build time). */
export const EDGE_URL = process.env.NEXT_PUBLIC_AUTH_EDGE_URL ?? 'http://localhost:4100';
/** Tenants' web addresses are <subdomain>.<this> (matches the API's TENANT_BASE_DOMAIN). */
export const TENANT_DOMAIN = process.env.NEXT_PUBLIC_TENANT_BASE_DOMAIN ?? 'localhost';
/** Browser-facing URL of the control plane's public endpoints (status page, help articles, ratings). */
export const CONTROL_URL = process.env.NEXT_PUBLIC_CONTROL_PLANE_URL ?? 'http://localhost:4400';

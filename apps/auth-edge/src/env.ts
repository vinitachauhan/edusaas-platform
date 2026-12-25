import { baseEnvSchema, loadEnv, REGIONS, z } from '@edusaas/config';

const pem = z.string().transform((v) => v.replace(/\\n/g, '\n'));
/** "in=http://localhost:4000,us=http://localhost:4010" → { in: …, us: … } */
const regionUrls = z.string().transform((v, c) => {
  const out: Partial<Record<(typeof REGIONS)[number], string>> = {};
  for (const pair of v
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)) {
    const [region, url] = pair.split('=');
    if (!region || !url || !(REGIONS as readonly string[]).includes(region)) {
      c.addIssue({ code: 'custom', message: `Bad region entry "${pair}"` });
      return z.NEVER;
    }
    out[region as (typeof REGIONS)[number]] = url;
  }
  return out;
});

export const authEdgeEnvSchema = baseEnvSchema.extend({
  AUTH_EDGE_PORT: z.coerce.number().int().positive().default(4100),
  /** Control-plane database, runtime role edusaas_edge. */
  GLOBAL_DATABASE_URL: z.string().url(),
  IDENTIFIER_PEPPER: z.string().min(32),
  /** Ed25519 private key (PKCS8 PEM) for signing identity assertions. */
  EDGE_ASSERTION_PRIVATE_KEY: pem,
  INTERNAL_SERVICE_TOKEN: z.string().min(32),
  /** Internal URLs of the regional APIs (edge → region calls). */
  REGION_API_URLS: regionUrls,
  /** Browser-facing URLs of the regional APIs, returned with assertions. Defaults to REGION_API_URLS. */
  REGION_PUBLIC_URLS: regionUrls.optional(),
  /** Region used for decoy responses when an identifier is unknown (no account enumeration). */
  DEFAULT_REGION: z.enum(REGIONS).default('in'),
  EDGE_SESSION_TTL_DAYS: z.coerce.number().int().positive().default(30),
  CORS_ORIGINS: z.string().default('http://localhost:3000'),
  /** Browser-facing URL of this edge; SSO redirect URIs are built from it. */
  AUTH_EDGE_PUBLIC_URL: z.string().url().default('http://localhost:4100'),
  /** Tenant web app: where SSO sign-in lands. */
  WEB_APP_URL: z.string().url().default('http://localhost:3000'),
  /** Google/Microsoft sign-in for tenant users; a provider is on when its id and secret are set. */
  SSO_GOOGLE_CLIENT_ID: z.string().optional(),
  SSO_GOOGLE_CLIENT_SECRET: z.string().optional(),
  SSO_GOOGLE_ISSUER: z.string().url().optional(),
  SSO_MICROSOFT_CLIENT_ID: z.string().optional(),
  SSO_MICROSOFT_CLIENT_SECRET: z.string().optional(),
  SSO_MICROSOFT_ISSUER: z.string().url().optional(),
  COOKIE_SECURE: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
});

export type AuthEdgeEnv = z.infer<typeof authEdgeEnvSchema>;
export const AUTH_EDGE_ENV = Symbol('AUTH_EDGE_ENV');
export const readAuthEdgeEnv = () => {
  const env = loadEnv(authEdgeEnvSchema);
  if ((env.APP_ENV === 'production' || env.APP_ENV === 'staging') && !env.COOKIE_SECURE) {
    throw new Error('COOKIE_SECURE must be true in staging or production');
  }
  return env;
};

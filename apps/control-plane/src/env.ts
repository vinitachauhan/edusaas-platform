import { baseEnvSchema, loadEnv, REGIONS, z } from '@edusaas/config';
import { controlMessagingEnv } from './infra/messaging';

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
const bool = (d: 'true' | 'false') =>
  z
    .enum(['true', 'false'])
    .default(d)
    .transform((v) => v === 'true');

export const controlEnvSchema = baseEnvSchema.extend({
  CONTROL_PLANE_PORT: z.coerce.number().int().positive().default(4400),
  /** Global database, runtime role edusaas_control. */
  CONTROL_DATABASE_URL: z.string().url(),
  /** Same pepper as the edge: finds a tenant user by email/phone HMAC for impersonation. */
  IDENTIFIER_PEPPER: z.string().min(32),
  /** Control plane ↔ regions, both directions; different from the edge's token. */
  CONTROL_PLANE_SERVICE_TOKEN: z.string().min(32),
  /** Ed25519 private key (PKCS8 PEM) that signs impersonation assertions. */
  CONTROL_ASSERTION_PRIVATE_KEY: pem,
  /** AES-256-GCM key (base64, 32 bytes) for staff TOTP secrets. */
  STAFF_MFA_ENCRYPTION_KEY: z.string().refine((v) => Buffer.from(v, 'base64').length === 32, {
    message: 'must be 32 bytes, base64',
  }),
  REGION_API_URLS: regionUrls,
  REGION_PUBLIC_URLS: regionUrls.optional(),
  /** The Admin console (admin.<domain>): CORS origin, WebAuthn origin, invite and SSO links. */
  ADMIN_APP_URL: z.string().url().default('http://localhost:3001'),
  /** The tenant web app, where an impersonation session opens. */
  WEB_APP_URL: z.string().url().default('http://localhost:3000'),
  /** Browser-facing URL of this API; SSO redirect URIs are built from it. */
  CONTROL_PLANE_PUBLIC_URL: z.string().url().default('http://localhost:4400'),
  WEBAUTHN_RP_ID: z.string().default('localhost'),
  WEBAUTHN_RP_NAME: z.string().default('EduSaaS Admin'),
  STAFF_SESSION_MAX_HOURS: z.coerce.number().int().min(1).max(24).default(12),
  STAFF_SESSION_IDLE_MINUTES: z.coerce.number().int().min(5).max(240).default(60),
  STAFF_INVITE_TTL_DAYS: z.coerce.number().int().min(1).max(30).default(7),
  SSO_GOOGLE_CLIENT_ID: z.string().optional(),
  SSO_GOOGLE_CLIENT_SECRET: z.string().optional(),
  SSO_GOOGLE_ISSUER: z.string().url().optional(),
  SSO_MICROSOFT_CLIENT_ID: z.string().optional(),
  SSO_MICROSOFT_CLIENT_SECRET: z.string().optional(),
  SSO_MICROSOFT_ISSUER: z.string().url().optional(),
  /** How often expired impersonations are closed in the regions. */
  SWEEP_INTERVAL_SECONDS: z.coerce.number().int().min(0).default(30),
  /** Billing clock (ADR 0005 §4): renewals, dunning, trial ends. 0 turns it off (tests drive it). */
  BILLING_TICK_SECONDS: z.coerce.number().int().min(0).default(60),
  /** FX provider base URL (Frankfurter: ECB reference rates, no key). */
  FX_PROVIDER_URL: z.string().url().default('https://api.frankfurter.dev/v1'),
  /** Razorpay (India). Without keys, outside staging and production, the simulated gateway stands in. */
  RAZORPAY_KEY_ID: z.string().optional(),
  RAZORPAY_KEY_SECRET: z.string().optional(),
  RAZORPAY_WEBHOOK_SECRET: z.string().optional(),
  /** Stripe (US and other countries), including Stripe Tax. */
  STRIPE_SECRET_KEY: z.string().optional(),
  STRIPE_WEBHOOK_SECRET: z.string().optional(),
  /** Signs the simulated gateway's webhooks (local, dev and test only). */
  SIMULATED_GATEWAY_SECRET: z.string().min(16).default('simulated-gateway-local-secret'),
  COOKIE_SECURE: bool('false'),

  // ---- Support desk (ADR 0006)
  /** Support clock: SLA breaches, auto-close, tracker sync, announcement email, data requests. 0 = off. */
  SUPPORT_TICK_SECONDS: z.coerce.number().int().min(0).default(60),
  /** Replies thread on support+<token>@<domain>. */
  SUPPORT_EMAIL_DOMAIN: z.string().default('support.edusaas.local'),
  /** HMAC-SHA256 secret for the inbound-email relay (provider adapter → POST /v1/support-hooks/email). */
  SUPPORT_INBOUND_SECRET: z.string().min(32).optional(),
  /** WhatsApp Business Cloud API webhook. */
  WHATSAPP_VERIFY_TOKEN: z.string().min(16).optional(),
  WHATSAPP_APP_SECRET: z.string().min(16).optional(),
  /** L3 escalation. Without keys, outside staging and production, a simulated tracker stands in. */
  ISSUE_TRACKER: z.enum(['linear', 'jira']).optional(),
  LINEAR_API_URL: z.string().url().default('https://api.linear.app/graphql'),
  LINEAR_API_KEY: z.string().optional(),
  LINEAR_TEAM_ID: z.string().optional(),
  LINEAR_WEBHOOK_SECRET: z.string().optional(),
  JIRA_BASE_URL: z.string().url().optional(),
  JIRA_EMAIL: z.string().optional(),
  JIRA_API_TOKEN: z.string().optional(),
  JIRA_PROJECT_KEY: z.string().optional(),
  JIRA_WEBHOOK_SECRET: z.string().optional(),
  /** Recent errors in the ticket's tenant context panel (Sentry issues API). */
  SENTRY_API_URL: z.string().url().default('https://sentry.io'),
  SENTRY_ORG: z.string().optional(),
  SENTRY_API_TOKEN: z.string().optional(),
  /** "in=edusaas-api-in,us=edusaas-api-us": the Sentry project of each region's API. */
  SENTRY_PROJECTS: z.string().optional(),

  // ---- Messages to billing contacts and ticket requesters (ADR 0011 §4)
  ...controlMessagingEnv,
});

export type ControlEnv = z.infer<typeof controlEnvSchema>;
export const CONTROL_ENV = Symbol('CONTROL_ENV');
export const readControlEnv = () => {
  const env = loadEnv(controlEnvSchema);
  if ((env.APP_ENV === 'production' || env.APP_ENV === 'staging') && !env.COOKIE_SECURE) {
    throw new Error('COOKIE_SECURE must be true in staging or production');
  }
  return env;
};

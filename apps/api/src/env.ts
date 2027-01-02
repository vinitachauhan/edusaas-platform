import { baseEnvSchema, loadEnv, REGIONS, z } from '@edusaas/config';
import { PAYROLL_PROVIDERS } from '@edusaas/payroll';

const pem = z.string().transform((v) => v.replace(/\\n/g, '\n'));

export const apiEnvSchema = baseEnvSchema.extend({
  API_PORT: z.coerce.number().int().positive().default(4000),
  REGION: z.enum(REGIONS).default('in'),
  /** Runtime role for tenant requests (edusaas_app). */
  DATABASE_URL: z.string().url(),
  /** Identity service role (edusaas_auth): sessions, credentials, tenant routing. */
  DATABASE_AUTH_URL: z.string().url(),
  REDIS_URL: z.string().url().optional(),
  CORS_ORIGINS: z.string().default('http://localhost:3000'),
  /** Tenant subdomains live under this domain, for example school.app.example.com. */
  TENANT_BASE_DOMAIN: z.string().default('localhost'),
  /** Internal URL of the auth edge, for person resolution and tenant registration. */
  AUTH_EDGE_URL: z.string().url(),
  /** Shared secret for edge ↔ region calls. Replace with mTLS/IAM auth before production (Phase 13). */
  INTERNAL_SERVICE_TOKEN: z.string().min(32),
  /** Ed25519 public key (SPKI PEM) of the auth edge, for verifying identity assertions. */
  EDGE_ASSERTION_PUBLIC_KEY: pem,
  /** Internal URL of the control-plane (Admin console) API, for feature flags (ADR 0004). */
  CONTROL_PLANE_URL: z.string().url(),
  /** Secret for control plane ↔ region calls; different from the edge's (ADR 0004). */
  CONTROL_PLANE_SERVICE_TOKEN: z.string().min(32),
  /** Ed25519 public key (SPKI PEM) of the control plane, for verifying impersonation assertions. */
  CONTROL_ASSERTION_PUBLIC_KEY: pem,
  /** Passkeys: the registrable domain credentials are bound to, and the web app origins allowed to use them. */
  WEBAUTHN_RP_ID: z.string().default('localhost'),
  WEBAUTHN_RP_NAME: z.string().default('EduSaaS'),
  WEBAUTHN_ORIGINS: z.string().default('http://localhost:3000'),
  /** Same pepper as the edge, so identifier HMACs match the global directory. */
  IDENTIFIER_PEPPER: z.string().min(32),
  /** 32-byte key (base64) for encrypting MFA secrets at rest. */
  MFA_ENCRYPTION_KEY: z
    .string()
    .refine((v) => Buffer.from(v, 'base64').length === 32, 'must be 32 bytes, base64'),
  SESSION_TTL_DAYS: z.coerce.number().int().positive().default(30),
  /**
   * `log` prints messages instead of sending them (local, dev and test only);
   * `providers` sends through the providers below (ADR 0011 §4).
   */
  MESSAGE_SENDER: z.enum(['log', 'providers']).default('log'),
  /** Statutory payroll figures (ADR 0013 §5): simulated is refused in staging and production. */
  PAYROLL_PROVIDER: z.enum(PAYROLL_PROVIDERS).default('simulated'),
  EMAIL_PROVIDER: z.enum(['log', 'ses']).optional(),
  SES_REGION: z.string().optional(),
  EMAIL_FROM: z.string().optional(),
  SES_CONFIGURATION_SET: z.string().optional(),
  /** Indian numbers: MSG91 with DLT templates. */
  SMS_PROVIDER_IN: z.enum(['none', 'msg91']).optional(),
  MSG91_AUTH_KEY: z.string().optional(),
  MSG91_SENDER: z.string().optional(),
  /** Other numbers: Twilio. */
  SMS_PROVIDER_INTL: z.enum(['none', 'twilio']).optional(),
  TWILIO_ACCOUNT_SID: z.string().optional(),
  TWILIO_AUTH_TOKEN: z.string().optional(),
  TWILIO_FROM: z.string().optional(),
  TWILIO_MESSAGING_SERVICE_SID: z.string().optional(),
  WHATSAPP_PROVIDER: z.enum(['none', 'meta']).optional(),
  WHATSAPP_ACCESS_TOKEN: z.string().optional(),
  WHATSAPP_PHONE_NUMBER_ID: z.string().optional(),
  /**
   * The platform's own DLT registrations for its SMS (sign-in codes, invitations):
   * entity id, header and a JSON map of template -> DLT template id.
   */
  SMS_DLT_ENTITY_ID: z.string().optional(),
  SMS_DLT_SENDER: z.string().optional(),
  SMS_DLT_TEMPLATES: z
    .string()
    .default('{}')
    .transform((v, c) => {
      try {
        return JSON.parse(v) as Record<string, string>;
      } catch {
        c.addIssue({ code: 'custom', message: 'SMS_DLT_TEMPLATES must be JSON' });
        return z.NEVER;
      }
    }),
  /** Web Push (VAPID, base64url). Local and test generate a key pair at start-up when unset. */
  VAPID_PUBLIC_KEY: z.string().optional(),
  VAPID_PRIVATE_KEY: z.string().optional(),
  VAPID_SUBJECT: z.string().default('mailto:support@edusaas.example'),
  /** Connections per database pool; a task holds an app and an auth pool per database. */
  DATABASE_POOL_MAX: z.coerce.number().int().min(2).max(100).default(10),
  /** One JSON line per request on stdout (method, route, status, time, tenant): on in deployed environments. */
  ACCESS_LOG: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  /** Cookies need Secure outside local development. */
  COOKIE_SECURE: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  /** Object storage for exports and attachments (ADR 0006 §11): `local` is refused in staging/production. */
  STORAGE_DRIVER: z.enum(['local', 's3']).default('local'),
  /** Local driver: folder (default: a per-region folder in the OS temp directory). */
  STORAGE_LOCAL_DIR: z.string().optional(),
  /** Local driver: public URL of this API, which serves /v1/files (default http://localhost:API_PORT). */
  STORAGE_PUBLIC_URL: z.string().url().optional(),
  /** Local driver: signs download URLs (default: derived from INTERNAL_SERVICE_TOKEN, local only). */
  STORAGE_SIGNING_SECRET: z.string().min(32).optional(),
  STORAGE_BUCKET: z.string().optional(),
  STORAGE_REGION: z.string().optional(),
  STORAGE_ENDPOINT: z.string().url().optional(),
  STORAGE_KMS_KEY_ID: z.string().optional(),
  /** Days an export stays downloadable (ADR 0006 §10). */
  EXPORT_RETENTION_DAYS: z.coerce.number().int().min(1).max(30).default(7),
  /** Largest class recording upload (ADR 0008 §8). */
  RECORDING_MAX_BYTES: z.coerce
    .number()
    .int()
    .min(1024)
    .default(2 * 1024 * 1024 * 1024),
  /** Retry sweep for absence alerts and other notifications (0 = off; tests flush themselves). */
  NOTIFY_SWEEP_SECONDS: z.coerce.number().int().min(0).default(30),
  /** In-process data-job sweep when there is no Redis (0 = off; tests run jobs themselves). */
  DATA_JOB_SWEEP_SECONDS: z.coerce.number().int().min(0).default(60),
  /**
   * Communication clock: held chat notifications, PTM reminders, scheduled reports,
   * file and visitor clean-up (ADR 0011; 0 = off, tests tick themselves).
   */
  COMMS_TICK_SECONDS: z.coerce.number().int().min(0).default(300),
  /** Fee tick: fines, reminders and nightly reconciliation (ADR 0010; 0 = off, tests tick themselves). */
  FEES_TICK_SECONDS: z.coerce.number().int().min(0).default(3600),
  /** Public URL of this API: simulated gateway pages and the webhook URL shown to Accountants. */
  API_PUBLIC_URL: z.string().url().optional(),
  /** Web app URL for return links after paying online (default: the first CORS origin). */
  WEB_APP_URL: z.string().url().optional(),
  /**
   * Platform-mode fee collection and payouts (ADR 0010 §6, §8). Used only for tenants with
   * the fees.platform_mode flag, which stays off until Q8 (payment aggregator) is cleared.
   */
  PLATFORM_RAZORPAY_KEY_ID: z.string().optional(),
  PLATFORM_RAZORPAY_KEY_SECRET: z.string().optional(),
  PLATFORM_RAZORPAY_WEBHOOK_SECRET: z.string().optional(),
  RAZORPAYX_ACCOUNT_NUMBER: z.string().optional(),
  PLATFORM_STRIPE_SECRET_KEY: z.string().optional(),
  PLATFORM_STRIPE_WEBHOOK_SECRET: z.string().optional(),
  /** Platform commission on platform-mode fee payments, in basis points (100 = 1%). */
  PLATFORM_FEE_BP: z.coerce.number().int().min(0).max(1000).default(0),
  /**
   * Live classes (ADR 0012). `local` signs real tokens but keeps rooms and egress in
   * memory, for development and tests; it is refused in staging and production.
   */
  LIVE_PROVIDER: z.enum(['livekit', 'local']).default('local'),
  /** The SFU address browsers connect to (one LiveKit deployment per region). */
  LIVEKIT_URL: z.string().default('ws://localhost:7880'),
  LIVEKIT_API_KEY: z.string().min(3).default('devkey'),
  LIVEKIT_API_SECRET: z.string().min(6).default('secret'),
  /** Where Track Egress writes raw files: the region bucket (s3) or a folder shared with egress (local). */
  LIVE_EGRESS_OUTPUT: z.enum(['s3', 'local']).default('local'),
  /** Egress S3 credentials; leave empty to use the egress nodes' own IAM role. */
  LIVE_EGRESS_S3_ACCESS_KEY: z.string().optional(),
  LIVE_EGRESS_S3_SECRET: z.string().optional(),
  /** Live clock: class time-outs, auto-attendance, tiers, warnings, deletion (0 = off, tests tick themselves). */
  LIVE_TICK_SECONDS: z.coerce.number().int().min(0).default(300),
  /** Transport clock: closes trips left running, prunes old bus positions (0 = off). */
  TRANSPORT_TICK_SECONDS: z.coerce.number().int().min(0).default(900),
  /** Phase 14: closes past canteen menus and writes the wallet balance check. 0 turns it off. */
  CANTEEN_TICK_SECONDS: z.coerce.number().int().min(0).default(3600),
  /** Requests a minute allowed to each Enterprise API key (ADR 0015 section 1). */
  API_KEY_RATE_PER_MINUTE: z.coerce.number().int().min(1).default(600),
  /**
   * Enterprise dedicated databases in this region (ADR 0015 section 2), as JSON:
   * {"<key>": {"app": "<edusaas_app url>", "auth": "<edusaas_auth url>"}}. A tenant
   * lives in one when its app.tenant_route.database_key names the key.
   */
  DEDICATED_DATABASES: z
    .string()
    .default('{}')
    .transform((v, c) => {
      try {
        return JSON.parse(v) as unknown;
      } catch {
        c.addIssue({ code: 'custom', message: 'must be JSON' });
        return z.NEVER;
      }
    })
    .pipe(
      z.record(
        z.string().regex(/^[a-z][a-z0-9_]{1,30}$/),
        z.object({ app: z.string().url(), auth: z.string().url() }),
      ),
    ),
  /** Where an organisation's custom domain points its CNAME (default custom.<TENANT_BASE_DOMAIN>). */
  CUSTOM_DOMAIN_TARGET: z.string().optional(),
  /** On SIGTERM: seconds to keep serving while the load balancer stops routing here. */
  SHUTDOWN_DRAIN_SECONDS: z.coerce.number().int().min(0).max(120).default(15),
  /** Error reporting (optional). Events are tagged with the tenant id, never personal data. */
  SENTRY_DSN: z.string().url().optional(),
});

export type ApiEnv = z.infer<typeof apiEnvSchema>;
export const API_ENV = Symbol('API_ENV');

export function readApiEnv(): ApiEnv {
  const env = loadEnv(apiEnvSchema);
  if (env.APP_ENV === 'production' || env.APP_ENV === 'staging') {
    if (env.MESSAGE_SENDER === 'log')
      throw new Error('MESSAGE_SENDER=log is not allowed in staging or production');
    if (env.PAYROLL_PROVIDER === 'simulated')
      throw new Error('PAYROLL_PROVIDER=simulated is not allowed in staging or production');
    if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY)
      throw new Error(
        'VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY are required in staging or production',
      );
    if (!env.COOKIE_SECURE) throw new Error('COOKIE_SECURE must be true in staging or production');
    if (!env.REDIS_URL)
      throw new Error('REDIS_URL is required in staging or production (shared rate limits)');
    if (env.STORAGE_DRIVER !== 's3')
      throw new Error('STORAGE_DRIVER=s3 is required in staging or production');
    if (env.LIVE_PROVIDER !== 'livekit')
      throw new Error('LIVE_PROVIDER=livekit is required in staging or production');
    if (env.LIVEKIT_API_KEY === 'devkey' || env.LIVEKIT_API_SECRET.length < 32)
      throw new Error('Set a real LIVEKIT_API_KEY and a LIVEKIT_API_SECRET of 32+ characters');
    if (!env.LIVEKIT_URL.startsWith('wss://'))
      throw new Error('LIVEKIT_URL must use wss:// in staging or production');
    if (env.LIVE_EGRESS_OUTPUT !== 's3')
      throw new Error('LIVE_EGRESS_OUTPUT=s3 is required in staging or production');
  }
  return env;
}

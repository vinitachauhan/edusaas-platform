import { baseEnvSchema, loadEnv, REGIONS, z } from '@edusaas/config';
import { PAYROLL_PROVIDERS } from '@edusaas/payroll';

export const workerEnvSchema = baseEnvSchema.extend({
  WORKER_HEALTH_PORT: z.coerce.number().int().positive().default(4200),
  REGION: z.enum(REGIONS).default('in'),
  /** Unset = queues disabled (machines without Redis). Required outside local. */
  REDIS_URL: z.string().url().optional(),
  /** Region database, application role (edusaas_app): jobs run under RLS. Unset = no data jobs. */
  DATABASE_URL: z.string().url().optional(),
  /** Set when DATABASE_URL is an Enterprise dedicated database: this worker takes its queue only. */
  DATABASE_KEY: z
    .string()
    .regex(/^[a-z][a-z0-9_]{1,30}$/)
    .optional(),
  /** Where finished jobs are reported (the control plane reconciles if a report is lost). */
  CONTROL_PLANE_URL: z.string().url().optional(),
  CONTROL_PLANE_SERVICE_TOKEN: z.string().min(32).optional(),
  /** Same object storage as the regional API (ADR 0006 §11). */
  STORAGE_DRIVER: z.enum(['local', 's3']).default('local'),
  STORAGE_LOCAL_DIR: z.string().optional(),
  STORAGE_PUBLIC_URL: z.string().url().optional(),
  STORAGE_SIGNING_SECRET: z.string().min(32).optional(),
  STORAGE_BUCKET: z.string().optional(),
  STORAGE_REGION: z.string().optional(),
  STORAGE_ENDPOINT: z.string().url().optional(),
  STORAGE_KMS_KEY_ID: z.string().optional(),
  EXPORT_RETENTION_DAYS: z.coerce.number().int().min(1).max(30).default(7),
  /** Sweeper: re-runs jobs still queued (a lost queue message) and deletes expired files. */
  DATA_JOB_SWEEP_SECONDS: z.coerce.number().int().min(0).default(300),
  /** Statutory payroll figures (ADR 0013 §5): simulated is refused in staging and production. */
  PAYROLL_PROVIDER: z.enum(PAYROLL_PROVIDERS).default('simulated'),
});
export type WorkerEnv = z.infer<typeof workerEnvSchema>;
export const WORKER_ENV = Symbol('WORKER_ENV');
export function readWorkerEnv(): WorkerEnv {
  const env = loadEnv(workerEnvSchema);
  if (
    (env.APP_ENV === 'production' || env.APP_ENV === 'staging') &&
    env.PAYROLL_PROVIDER === 'simulated'
  )
    throw new Error('PAYROLL_PROVIDER=simulated is not allowed in staging or production');
  return env;
}

import { baseEnvSchema, loadEnv, REGIONS, z } from '@edusaas/config';

export const mediaEnvSchema = baseEnvSchema.extend({
  MEDIA_WORKER_HEALTH_PORT: z.coerce.number().int().positive().default(4300),
  REGION: z.enum(REGIONS).default('in'),
  /** Region database, application role: tracks are claimed under RLS per organisation. Unset = idle. */
  DATABASE_URL: z.string().url().optional(),
  /** Same object storage as the regional API. */
  STORAGE_DRIVER: z.enum(['local', 's3']).default('local'),
  STORAGE_LOCAL_DIR: z.string().optional(),
  STORAGE_PUBLIC_URL: z.string().url().optional(),
  STORAGE_SIGNING_SECRET: z.string().min(32).optional(),
  STORAGE_BUCKET: z.string().optional(),
  STORAGE_REGION: z.string().optional(),
  STORAGE_ENDPOINT: z.string().url().optional(),
  STORAGE_KMS_KEY_ID: z.string().optional(),
  /** `simulated` is for development and tests only (refused in staging and production). */
  MEDIA_TRANSCODER: z.enum(['ffmpeg', 'simulated']).default('ffmpeg'),
  /** CPU SVT-AV1 until the Q11 benchmark says otherwise. */
  MEDIA_ENCODER: z.enum(['svt', 'nvenc']).default('svt'),
  MEDIA_CAMERA_CODEC: z.enum(['av1', 'hevc']).default('av1'),
  MEDIA_AUDIO_KBPS: z.coerce.number().int().min(32).max(48).default(40),
  MEDIA_POLL_SECONDS: z.coerce.number().int().min(0).default(30),
  MEDIA_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(3),
  /** Scratch space for one track at a time (raw + encoded + segments). */
  MEDIA_WORK_DIR: z.string().optional(),
  FFMPEG_PATH: z.string().default('ffmpeg'),
  FFPROBE_PATH: z.string().default('ffprobe'),
});
export type MediaEnv = z.infer<typeof mediaEnvSchema>;

export function readMediaEnv(): MediaEnv {
  const env = loadEnv(mediaEnvSchema);
  if (
    (env.APP_ENV === 'production' || env.APP_ENV === 'staging') &&
    env.MEDIA_TRANSCODER !== 'ffmpeg'
  )
    throw new Error('MEDIA_TRANSCODER=ffmpeg is required in staging or production');
  return env;
}

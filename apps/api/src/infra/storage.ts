import { createHmac } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createStorage, type ObjectStorage } from '@edusaas/storage';
import type { ApiEnv } from '../env';

export const STORAGE = Symbol('STORAGE');
export type { ObjectStorage };

/** The region's object storage: S3 in staging/production, a local folder elsewhere (ADR 0006 §11). */
export function storageFrom(env: ApiEnv): ObjectStorage {
  return createStorage({
    APP_ENV: env.APP_ENV,
    STORAGE_DRIVER: env.STORAGE_DRIVER,
    STORAGE_LOCAL_DIR:
      env.STORAGE_LOCAL_DIR ?? path.join(tmpdir(), `edusaas-storage-${env.REGION}`),
    STORAGE_PUBLIC_URL: env.STORAGE_PUBLIC_URL ?? `http://localhost:${env.API_PORT}`,
    // Local only (createStorage refuses local storage in staging/production).
    STORAGE_SIGNING_SECRET:
      env.STORAGE_SIGNING_SECRET ??
      createHmac('sha256', env.INTERNAL_SERVICE_TOKEN).update('storage-signing').digest('hex'),
    STORAGE_BUCKET: env.STORAGE_BUCKET,
    STORAGE_REGION: env.STORAGE_REGION,
    STORAGE_ENDPOINT: env.STORAGE_ENDPOINT,
    STORAGE_KMS_KEY_ID: env.STORAGE_KMS_KEY_ID,
  });
}

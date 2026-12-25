import { apiRequest, type RequestOptions } from '@edusaas/web-client';

/** Browser-facing URL of the Admin console API (inlined at build time). */
export const CONTROL_URL = process.env.NEXT_PUBLIC_CONTROL_PLANE_URL ?? 'http://localhost:4400';

export const cp = <T>(path: string, opts?: RequestOptions) =>
  apiRequest<T>(CONTROL_URL, path, opts);

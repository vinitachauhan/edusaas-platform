import { Inject, Injectable } from '@nestjs/common';
import { AppError } from '@edusaas/http';
import { INTERNAL_TOKEN_HEADER } from '@edusaas/identity';
import { CONTROL_ENV, type ControlEnv } from '../env';

export type Region = 'in' | 'us';

export class RegionCallError extends AppError {}

/** Control plane → regional API (`/internal/v1/platform/*`). Regional errors pass through. */
@Injectable()
export class RegionClient {
  constructor(@Inject(CONTROL_ENV) private readonly env: ControlEnv) {}

  isKnown(region: string): region is Region {
    return region in this.env.REGION_API_URLS;
  }

  publicUrl(region: Region): string | undefined {
    return (this.env.REGION_PUBLIC_URLS ?? this.env.REGION_API_URLS)[region];
  }

  async call<T>(region: Region, method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const base = this.env.REGION_API_URLS[region];
    if (!base) throw new AppError(503, 'region_unavailable', `Region ${region} is not configured`);
    let res: Response;
    try {
      res = await fetch(new URL(path, base), {
        method,
        headers: {
          'content-type': 'application/json',
          [INTERNAL_TOKEN_HEADER]: this.env.CONTROL_PLANE_SERVICE_TOKEN,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new AppError(503, 'region_unavailable', `Region ${region} is not reachable`);
    }
    const text = await res.text();
    const json = text ? (JSON.parse(text) as unknown) : undefined;
    if (!res.ok) {
      const e = (
        json as { error?: { code?: string; message?: string; details?: unknown } } | undefined
      )?.error;
      throw new RegionCallError(
        res.status,
        e?.code ?? 'region_error',
        e?.message ?? `Region ${region} returned ${res.status}`,
        e?.details,
      );
    }
    return json as T;
  }
}

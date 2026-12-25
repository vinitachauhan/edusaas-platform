import type { Fix, Punch } from './parsers';

/** The most punches the API takes in one call. */
export const PUNCH_BATCH = 500;
/** The most fixes the API takes in one call. */
export const FIX_BATCH = 100;

export interface DeviceClientOptions {
  /** The region API, e.g. https://api.in.example.com */
  baseUrl: string;
  tenantId: string;
  /** The device key shown once at registration (`edd_…`). */
  key: string;
  /** Attempts per batch, counting the first. */
  attempts?: number;
  /** Delay before the first retry; doubles each time. */
  backoffMs?: number;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

export interface PunchResult {
  code: string;
  at: string;
  result: 'applied' | 'duplicate' | 'unknown_code' | 'ignored' | 'rejected';
  reason?: string;
  who?: 'student' | 'staff';
}

/** An answer the API gave that retrying will not change (4xx other than 429). */
export class DeviceRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'DeviceRequestError';
  }
}

/**
 * Posts what a device produced through the guarded API (ADR 0014 section 1). Batches
 * to the API's limits and retries network failures, 429 and 5xx with backoff. Retrying
 * is safe: the server keeps every punch once, so a replayed batch answers "duplicate".
 */
export class DeviceClient {
  private readonly attempts: number;
  private readonly backoffMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly opts: DeviceClientOptions) {
    this.attempts = Math.max(1, opts.attempts ?? 5);
    this.backoffMs = opts.backoffMs ?? 500;
    this.fetchImpl = opts.fetch ?? fetch;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  async pushPunches(punches: readonly Punch[]) {
    const results: PunchResult[] = [];
    const counts: Record<string, number> = {};
    for (let i = 0; i < punches.length; i += PUNCH_BATCH) {
      const body = await this.post<{ results: PunchResult[]; counts: Record<string, number> }>(
        '/v1/devices/punches',
        { punches: punches.slice(i, i + PUNCH_BATCH) },
      );
      results.push(...body.results);
      for (const [k, v] of Object.entries(body.counts)) counts[k] = (counts[k] ?? 0) + v;
    }
    return { results, counts };
  }

  async pushFixes(fixes: readonly Fix[], tripId?: string) {
    let stored = 0;
    for (let i = 0; i < fixes.length; i += FIX_BATCH) {
      const body = await this.post<{ stored: number }>('/v1/transport/positions', {
        ...(tripId ? { tripId } : {}),
        fixes: fixes.slice(i, i + FIX_BATCH),
      });
      stored += body.stored;
    }
    return { stored };
  }

  private async post<T>(path: string, body: unknown): Promise<T> {
    let last: unknown;
    for (let attempt = 1; attempt <= this.attempts; attempt++) {
      try {
        const res = await this.fetchImpl(new URL(path, this.opts.baseUrl), {
          method: 'POST',
          headers: {
            authorization: `Device ${this.opts.key}`,
            'x-tenant-id': this.opts.tenantId,
            'content-type': 'application/json',
          },
          body: JSON.stringify(body),
        });
        if (res.ok) return (await res.json()) as T;
        const err = (await res.json().catch(() => ({}))) as {
          error?: { code?: string; message?: string };
        };
        const e = new DeviceRequestError(
          res.status,
          err.error?.code ?? `http_${res.status}`,
          err.error?.message ?? res.statusText,
        );
        if (res.status !== 429 && res.status < 500) throw e;
        last = e;
      } catch (e) {
        if (e instanceof DeviceRequestError && e.status !== 429 && e.status < 500) throw e;
        last = e;
      }
      if (attempt < this.attempts) await this.sleep(this.backoffMs * 2 ** (attempt - 1));
    }
    throw last instanceof Error ? last : new Error('Request failed');
  }
}

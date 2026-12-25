import { Logger } from '@nestjs/common';
import { AppError } from '@edusaas/http';
import { INTERNAL_TOKEN_HEADER } from '@edusaas/identity';

export interface StartSubscriptionInput {
  region: 'in' | 'us';
  country: string;
  legalName: string;
  isDemo?: boolean;
  contact?: { email?: string | null; phone?: string | null };
}

/** Regional API → control-plane (Admin console) API (ADR 0004, ADR 0005). */
export interface ControlPlaneClient {
  /** Evaluated feature flags for one tenant: key → on/off. */
  tenantFlags(tenantId: string): Promise<Record<string, boolean>>;
  /** Tells the console an impersonation ended here (the staff member signed out). Best effort. */
  impersonationEnded(impersonationId: string, reason: string): Promise<void>;
  /** Starts the trial for a newly provisioned tenant (Flow 1). Idempotent. */
  startSubscription(tenantId: string, input: StartSubscriptionInput): Promise<void>;
  /**
   * The owner's billing page, proxied: `path` is below `/internal/v1/tenants/:id/billing`.
   * Errors keep the control plane's status and code.
   */
  billing<T = unknown>(
    tenantId: string,
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
  ): Promise<T>;
  /**
   * Support, data requests, help articles and announcements (ADR 0006): `path` is below
   * `/internal/v1/support/tenants/:id`. Errors keep the control plane's status and code.
   */
  support<T = unknown>(
    tenantId: string,
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
  ): Promise<T>;
}

export const CONTROL_PLANE = Symbol('CONTROL_PLANE');

export class ControlPlaneError extends AppError {}

export class HttpControlPlaneClient implements ControlPlaneClient {
  private readonly logger = new Logger('ControlPlane');

  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
  ) {}

  private async call(
    method: string,
    path: string,
    body?: unknown,
    timeoutMs = 5_000,
    unavailable = {
      code: 'billing_unavailable',
      message: 'Billing is not reachable right now. Try again shortly.',
    },
  ): Promise<unknown> {
    let res: Response;
    try {
      res = await fetch(new URL(path, this.baseUrl), {
        method,
        headers: { 'content-type': 'application/json', [INTERNAL_TOKEN_HEADER]: this.token },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new ControlPlaneError(503, unavailable.code, unavailable.message);
    }
    const text = await res.text();
    const json = text ? (JSON.parse(text) as unknown) : undefined;
    if (!res.ok) {
      const e = (
        json as { error?: { code?: string; message?: string; details?: unknown } } | undefined
      )?.error;
      throw new ControlPlaneError(
        res.status >= 500 ? 502 : res.status,
        e?.code ?? 'control_plane_error',
        e?.message ?? `Control plane ${method} ${path} → ${res.status}`,
        e?.details,
      );
    }
    return json;
  }

  async tenantFlags(tenantId: string) {
    const r = (await this.call('GET', `/internal/v1/tenants/${tenantId}/flags`)) as {
      flags: Record<string, boolean>;
    };
    return r.flags;
  }

  async impersonationEnded(impersonationId: string, reason: string) {
    await this.call('POST', `/internal/v1/impersonations/${impersonationId}/ended`, {
      reason,
    }).catch((e: Error) =>
      this.logger.warn(
        `Could not report the end of impersonation ${impersonationId}: ${e.message}`,
      ),
    );
  }

  async startSubscription(tenantId: string, input: StartSubscriptionInput) {
    await this.call('POST', `/internal/v1/tenants/${tenantId}/subscription`, input, 15_000);
  }

  async billing<T>(
    tenantId: string,
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
  ): Promise<T> {
    // Gateway calls (checkout, off-session charges) can take a while.
    return (await this.call(
      method,
      `/internal/v1/tenants/${tenantId}/billing${path}`,
      body,
      30_000,
    )) as T;
  }

  async support<T>(
    tenantId: string,
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
  ): Promise<T> {
    return (await this.call(
      method,
      `/internal/v1/support/tenants/${tenantId}${path}`,
      body,
      15_000,
      {
        code: 'support_unavailable',
        message: 'Support is not reachable right now. Try again shortly.',
      },
    )) as T;
  }
}

import { INTERNAL_TOKEN_HEADER } from '@edusaas/identity';
import { AppError } from '../common/errors';

export interface ResolvedPerson {
  personId: string;
  homeRegion: 'in' | 'us';
  regions: Array<'in' | 'us'>;
  created: boolean;
}

export interface TenantReservation {
  tenantId: string;
  region: string;
  subdomain: string;
  orgType: string;
  name: string;
  country: string;
  isDemo?: boolean;
}

/** Regional API → auth edge internal calls: the global person and tenant directory (D4). */
export interface DirectoryClient {
  resolvePerson(
    identifiers: Array<{ kind: 'email' | 'phone'; hmac: string }>,
    region: string,
  ): Promise<ResolvedPerson>;
  reserveTenant(entry: TenantReservation): Promise<void>;
  setTenantStatus(tenantId: string, status: 'active' | 'suspended' | 'deleted'): Promise<void>;
  releaseTenant(tenantId: string): Promise<void>;
}

export const DIRECTORY = Symbol('DIRECTORY');

export class HttpDirectoryClient implements DirectoryClient {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
  ) {}

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(new URL(path, this.baseUrl), {
      method,
      headers: { 'content-type': 'application/json', [INTERNAL_TOKEN_HEADER]: this.token },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    const text = await res.text();
    const json = text ? (JSON.parse(text) as unknown) : undefined;
    if (!res.ok) {
      const err = (json as { error?: { code?: string; message?: string } } | undefined)?.error;
      throw new AppError(
        res.status === 409 ? 409 : 502,
        err?.code ?? 'directory_error',
        err?.message ?? `Directory ${res.status}`,
      );
    }
    return json as T;
  }

  resolvePerson(identifiers: Array<{ kind: 'email' | 'phone'; hmac: string }>, region: string) {
    return this.call<ResolvedPerson>('POST', '/internal/v1/persons/resolve', {
      identifiers,
      region,
    });
  }

  async reserveTenant(entry: TenantReservation) {
    await this.call('POST', '/internal/v1/tenants', entry);
  }

  async setTenantStatus(tenantId: string, status: 'active' | 'suspended' | 'deleted') {
    await this.call('PATCH', `/internal/v1/tenants/${tenantId}`, { status });
  }

  async releaseTenant(tenantId: string) {
    await this.call('DELETE', `/internal/v1/tenants/${tenantId}`);
  }
}

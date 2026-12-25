import { apiRequest, type RequestOptions } from '@edusaas/web-client';

/** The organisation open in this tab: kept per tab, so two tabs can show two organisations. */
export interface CurrentTenant {
  tenantId: string;
  name: string;
  region: 'in' | 'us';
  apiUrl: string;
  impersonation?: boolean;
}

const KEY = 'eds.tenant';

export function currentTenant(): CurrentTenant | null {
  try {
    const raw = sessionStorage.getItem(KEY);
    return raw ? (JSON.parse(raw) as CurrentTenant) : null;
  } catch {
    return null;
  }
}

export function setCurrentTenant(t: CurrentTenant | null) {
  // Offline registers and unsent marks belong to one organisation and one sign-in.
  if (currentTenant()?.tenantId !== t?.tenantId || !t)
    void import('./attendance').then((a) => a.clearOfflineData(t?.tenantId ?? null));
  if (t) sessionStorage.setItem(KEY, JSON.stringify(t));
  else sessionStorage.removeItem(KEY);
}

/** Calls the open organisation's regional API with the region's session cookie. */
export function regionApi<T>(t: CurrentTenant, path: string, opts: RequestOptions = {}) {
  return apiRequest<T>(t.apiUrl, path, {
    ...opts,
    headers: { 'x-tenant-id': t.tenantId, ...opts.headers },
  });
}

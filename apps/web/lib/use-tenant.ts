'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import type { Terminology } from '@edusaas/domain';
import { ApiError } from '@edusaas/web-client';
import { CONTROL_URL } from './config';
import { describeError } from './errors';
import { currentTenant, type CurrentTenant, regionApi } from './tenant';

export interface TenantInfo {
  tenant: {
    id: string;
    name: string;
    subscriptionState: string;
    orgType: string;
    country: string;
    timezone: string;
    currency: string;
    /** What this organisation calls its groups and people (ADR 0007 §1). */
    terminology: Terminology;
    /** Modules in the plan; null means every module. */
    enabledModules?: string[] | null;
    planFeatures?: string[];
  };
  permissions: Record<string, string[]>;
  impersonation: unknown;
}

/**
 * The organisation open in this tab and what the person may do there. Sends the
 * person to the organisation picker when none is open or the session has ended.
 */
export function useTenant(opts: { optional?: boolean } = {}) {
  const router = useRouter();
  const [tenant] = useState<CurrentTenant | null>(currentTenant);
  const [info, setInfo] = useState<TenantInfo | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!tenant) {
      if (!opts.optional) router.replace('/switch');
      return;
    }
    regionApi<TenantInfo>(tenant, '/v1/tenant')
      .then(setInfo)
      .catch((e: unknown) => {
        if (e instanceof ApiError && e.status === 401) {
          if (!opts.optional) router.replace('/switch');
        } else setError(describeError(e));
      });
  }, [tenant, router, opts.optional]);

  const can = (key: string) => !!info?.permissions[key];
  /** Whether the plan includes a module (the API refuses it otherwise). */
  const hasModule = (m: string) =>
    !!info && (!info.tenant.enabledModules || info.tenant.enabledModules.includes(m));
  return { tenant, info, error, can, hasModule, impersonating: !!info?.impersonation };
}

/**
 * Anonymous calls to the control plane's public endpoints. No cookies are sent:
 * these endpoints allow any origin and must not see a session.
 */
export async function publicApi<T>(path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(new URL(path, CONTROL_URL), {
      method: body === undefined ? 'GET' : 'POST',
      credentials: 'omit',
      headers: {
        accept: 'application/json',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, 'network', 'The service could not be reached.');
  }
  const text = await res.text();
  const json = text ? (JSON.parse(text) as unknown) : undefined;
  if (!res.ok) {
    const e = (json as { error?: { code?: string; message?: string } } | undefined)?.error;
    throw new ApiError(
      res.status,
      e?.code ?? 'error',
      e?.message ?? `Request failed (${res.status})`,
    );
  }
  return json as T;
}

/** Uploads one file as the raw request body to the open organisation's region. */
export async function uploadAttachment(t: CurrentTenant, file: File) {
  let res: Response;
  try {
    res = await fetch(new URL('/v1/support/attachments', t.apiUrl), {
      method: 'POST',
      credentials: 'include',
      headers: {
        accept: 'application/json',
        'content-type': file.type || 'application/octet-stream',
        'x-file-name': encodeURIComponent(file.name),
        'x-tenant-id': t.tenantId,
        'x-eds-csrf': '1',
      },
      body: file,
    });
  } catch {
    throw new ApiError(0, 'network', 'The service could not be reached.');
  }
  const json = (await res.json().catch(() => undefined)) as
    | {
        key: string;
        name: string;
        size: number;
        contentType: string;
        error?: { code?: string; message?: string };
      }
    | undefined;
  if (!res.ok || !json) {
    throw new ApiError(
      res.status,
      json?.error?.code ?? 'error',
      json?.error?.message ?? `Upload failed (${res.status})`,
    );
  }
  return { key: json.key, name: json.name, size: json.size, contentType: json.contentType };
}

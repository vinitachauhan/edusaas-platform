'use client';

import { useCallback, useEffect, useState } from 'react';
import type { GroupKind, OrgType, Terminology } from '@edusaas/domain';
import { ApiError } from '@edusaas/web-client';
import { describeError } from './errors';
import { type CurrentTenant, regionApi } from './tenant';

export type { GroupKind, Terminology };

export interface Branch {
  id: string;
  name: string;
  code: string | null;
  address: string | null;
  phone: string | null;
  workingDays: number[];
  archived: boolean;
  canManage: boolean;
}

export interface Group {
  id: string;
  branchId: string;
  parentId: string | null;
  departmentId: string | null;
  academicYearId: string | null;
  kind: GroupKind;
  name: string;
  code: string | null;
  capacity: number | null;
  roomId: string | null;
  sortOrder: number;
  archived: boolean;
  displayName: string;
}

export interface AcademicYear {
  id: string;
  name: string;
  startsOn: string;
  endsOn: string;
  isCurrent: boolean;
  closed: boolean;
}

export interface Structure {
  orgType: OrgType;
  terminology: Terminology;
  overrides: Record<string, unknown>;
  branches: Branch[];
  departments: { id: string; branchId: string; name: string }[];
  subjects: { id: string; name: string; code: string | null; departmentId: string | null }[];
  academicYears: AcademicYear[];
  groups: Group[];
}

/** The organisation's setup, in its own words (ADR 0007 §1). */
export function useStructure(tenant: CurrentTenant | null, enabled = true) {
  const r = useResource<Structure>(tenant, enabled ? '/v1/structure' : null);
  return { structure: r.data, error: r.error, reload: r.reload };
}

/** GETs a region path whenever it changes; `null` waits (for permissions, an id…). */
export function useResource<T>(tenant: CurrentTenant | null, path: string | null) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    if (!tenant || !path) return Promise.resolve();
    return regionApi<T>(tenant, path)
      .then((d) => {
        setData(d);
        setError(null);
      })
      .catch((e: unknown) => setError(describeError(e)));
  }, [tenant, path]);
  useEffect(() => {
    void load();
  }, [load]);
  return { data, error, reload: load };
}

/** Runs a change and reports it: one notice or one error at a time, announced politely. */
export function useAction() {
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = useCallback(
    async <R>(p: () => Promise<R>, done?: string, after?: (r: R) => unknown): Promise<R | null> => {
      setBusy(true);
      try {
        const r = await p();
        setError(null);
        setNotice(done ?? null);
        await after?.(r);
        return r;
      } catch (e) {
        setNotice(null);
        setError(describeError(e));
        return null;
      } finally {
        setBusy(false);
      }
    },
    [],
  );
  return { notice, error, busy, run, setError };
}

/** Live groups as select options, labelled with their full names ("Class 6 Section A"). */
export function groupOptions(s: Structure | null, branchId?: string) {
  return (s?.groups ?? [])
    .filter((g) => !g.archived && (!branchId || g.branchId === branchId))
    .map((g) => ({ value: g.id, label: g.displayName }))
    .sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }));
}

export const branchOptions = (s: Structure | null) =>
  (s?.branches ?? []).filter((b) => !b.archived).map((b) => ({ value: b.id, label: b.name }));

/** Uploads a file as the raw request body (documents, imports). */
export async function uploadFile<T>(t: CurrentTenant, path: string, file: File): Promise<T> {
  let res: Response;
  try {
    res = await fetch(new URL(path, t.apiUrl), {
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
    (T & { error?: { code?: string; message?: string } }) | undefined;
  if (!res.ok || !json)
    throw new ApiError(
      res.status,
      json?.error?.code ?? 'error',
      json?.error?.message ?? `Upload failed (${res.status})`,
    );
  return json;
}

/** Downloads a file the API serves directly (templates), keeping the session cookie. */
export async function downloadFile(t: CurrentTenant, path: string, filename: string) {
  const res = await fetch(new URL(path, t.apiUrl), {
    credentials: 'include',
    headers: { 'x-tenant-id': t.tenantId },
  });
  if (!res.ok) throw new ApiError(res.status, 'error', `Download failed (${res.status})`);
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Days of the week, ISO numbering (1 = Monday). */
export const WEEKDAYS = [1, 2, 3, 4, 5, 6, 7] as const;
export const weekdayName = (d: number, style: 'short' | 'long' = 'short') =>
  new Intl.DateTimeFormat(undefined, { weekday: style, timeZone: 'UTC' }).format(
    new Date(Date.UTC(2024, 0, d)), // 1 Jan 2024 was a Monday
  );

export const dateText = (iso: string | null | undefined) =>
  iso
    ? new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' }).format(
        new Date(`${iso.slice(0, 10)}T00:00:00Z`),
      )
    : '—';

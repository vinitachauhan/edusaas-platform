'use client';

import { t } from '@edusaas/i18n';
import { type Structure, groupOptions, uploadFile } from './org';
import { type CurrentTenant, regionApi } from './tenant';

export type Audience = 'staff' | 'students' | 'parents';
export const AUDIENCES: Audience[] = ['staff', 'students', 'parents'];
export type Channel = 'in_app' | 'push' | 'email' | 'sms' | 'whatsapp';
export type FilePurpose = 'notice' | 'assignment' | 'submission' | 'material' | 'task' | 'visitor';

export interface FileInfo {
  id: string;
  filename: string;
  contentType: string;
  size: number;
}

export const audienceLabel = (a: Audience) =>
  t(
    a === 'staff'
      ? 'comms.aud.staff'
      : a === 'students'
        ? 'comms.aud.students'
        : 'comms.aud.parents',
  );

export const channelLabel = (c: Channel) =>
  t(
    c === 'in_app'
      ? 'comms.ch.inApp'
      : c === 'push'
        ? 'comms.ch.push'
        : c === 'email'
          ? 'comms.ch.email'
          : c === 'sms'
            ? 'comms.ch.sms'
            : 'comms.ch.whatsapp',
  );

/** "24 Dec 2026, 10:30" in the viewer's locale. */
export const when = (iso: string | null | undefined) =>
  iso
    ? new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(
        new Date(iso),
      )
    : '';

/** Local "YYYY-MM-DDTHH:MM" for a datetime-local input, from an ISO instant. */
export const toLocalInput = (d: Date) => {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};

/** A datetime-local value (the viewer's clock) as an ISO instant. */
export const fromLocalInput = (v: string) => new Date(v).toISOString();

/** Uploads one file for a Phase 9 item (ADR 0011 §9); attach it by id when saving. */
export function uploadFor(t: CurrentTenant, purpose: FilePurpose, file: File) {
  return uploadFile<{ fileId: string; filename: string }>(
    t,
    `/v1/uploads?purpose=${purpose}`,
    file,
  );
}

/** Opens a stored file through a short-lived signed link. */
export async function openFile(tenant: CurrentTenant, fileId: string) {
  const r = await regionApi<{ url: string }>(tenant, `/v1/uploads/${fileId}/url`);
  window.open(r.url, '_blank', 'noopener');
}

/** Place options for a notice or event: the organisation, a branch, or a class or section. */
export function placeOptions(s: Structure | null) {
  if (!s) return [{ value: '', label: t('comms.place.org') }];
  return [
    { value: '', label: t('comms.place.org') },
    ...s.branches.filter((b) => !b.archived).map((b) => ({ value: `b:${b.id}`, label: b.name })),
    ...groupOptions(s).map((g) => ({ value: `g:${g.value}`, label: g.label })),
  ];
}

export const placeFrom = (v: string) => ({
  branchId: v.startsWith('b:') ? v.slice(2) : null,
  groupId: v.startsWith('g:') ? v.slice(2) : null,
});

export const bytes = (n: number) =>
  n < 1024
    ? `${n} B`
    : n < 1_048_576
      ? `${(n / 1024).toFixed(0)} KB`
      : `${(n / 1_048_576).toFixed(1)} MB`;

const LOW_KEY = 'eds.lowBandwidth';
/**
 * Low-bandwidth mode (ADR 0011 §6): counts only, slower polling. A choice made on the
 * device wins; otherwise it follows the browser's Save-Data or a 2G connection.
 */
export const lowBandwidth = () => {
  try {
    const stored = localStorage.getItem(LOW_KEY);
    if (stored !== null) return stored === '1';
    const c = (
      navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }
    ).connection;
    return !!c && (!!c.saveData || c.effectiveType === '2g' || c.effectiveType === 'slow-2g');
  } catch {
    return false;
  }
};
export const setLowBandwidth = (on: boolean) => {
  try {
    localStorage.setItem(LOW_KEY, on ? '1' : '0');
  } catch {
    /* storage blocked: the default stays */
  }
};

'use client';

import { useEffect, useState } from 'react';
import { t } from '@edusaas/i18n';
import { ApiError } from '@edusaas/web-client';
import { type CurrentTenant, regionApi } from './tenant';

export const STATUSES = ['present', 'absent', 'late', 'half_day', 'excused'] as const;
export type Status = (typeof STATUSES)[number];

export const statusLabel = (s: Status | null) =>
  s ? t(`attendance.status.${s}`) : t('attendance.status.unmarked');

/** Short marks for grids, spelled out for screen readers. */
export const statusLetter: Record<Status, string> = {
  present: 'P',
  absent: 'A',
  late: 'L',
  half_day: 'H',
  excused: 'E',
};

export interface Slot {
  id: string;
  branchId: string;
  groupId: string;
  groupName: string;
  weekday: number;
  periodId: string;
  periodName: string;
  startsAt: string;
  endsAt: string;
  subjectId: string;
  subjectName: string;
  staffId: string | null;
  staffName: string | null;
  roomId: string | null;
  roomName: string | null;
}

export interface RegisterKey {
  kind: 'daily' | 'period';
  groupId?: string;
  slotId?: string;
  date: string;
}

export interface RegisterStudent {
  id: string;
  name: string;
  rollNo: string | null;
  admissionNo: string | null;
  inGroup: boolean;
  status: Status | null;
  note: string | null;
  source: string | null;
}

export interface Register {
  kind: 'daily' | 'period';
  date: string;
  groupId: string;
  groupName: string;
  branchId: string;
  slot: Slot | null;
  session: { id: string; version: number; recordingStatus: 'none' | 'pending' | 'ready' } | null;
  version: number;
  locksAt: string;
  locked: boolean;
  working: boolean;
  future: boolean;
  canMark: boolean;
  canEditAfterLock: boolean;
  students: RegisterStudent[];
}

export interface SaveResult {
  status: 'saved' | 'change_requested' | 'unchanged';
  sessionId: string;
  version: number;
  applied: number;
  unchanged: number;
  conflicts: { studentId: string; kept: Status; yours: Status }[];
  locked: boolean;
  changeId?: string;
  replayed?: boolean;
}

export interface SaveBody extends RegisterKey {
  opId: string;
  baseVersion: number | null;
  offline?: boolean;
  reason?: string | null;
  records: { studentId: string; status: Status; note?: string | null }[];
}

export const registerQuery = (k: RegisterKey) =>
  new URLSearchParams(
    Object.entries({ kind: k.kind, groupId: k.groupId, slotId: k.slotId, date: k.date }).filter(
      (e): e is [string, string] => !!e[1],
    ),
  ).toString();

// ─── Offline store (ADR 0008 §5) ────────────────────────────────────────────
//
// Rosters the device has opened, and saves waiting to be sent, in IndexedDB. Each
// save has an operation id, so sending it twice is harmless. Kept 7 days; cleared on
// sign-out, and when the tab switches to another organisation.

const DB = 'eds-offline';
const KEEP_MS = 7 * 86_400_000;

interface CachedRegister {
  key: string;
  tenantId: string;
  register: Register;
  savedAt: number;
}

export interface OutboxItem {
  opId: string;
  tenantId: string;
  apiUrl: string;
  label: string;
  body: SaveBody;
  createdAt: number;
  attempts: number;
  lastError: string | null;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('registers'))
        db.createObjectStore('registers', { keyPath: 'key' });
      if (!db.objectStoreNames.contains('outbox'))
        db.createObjectStore('outbox', { keyPath: 'opId' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB unavailable'));
  });
}

async function tx<T>(
  store: 'registers' | 'outbox',
  mode: IDBTransactionMode,
  fn: (s: IDBObjectStore) => IDBRequest<T> | void,
): Promise<T | undefined> {
  if (typeof indexedDB === 'undefined') return undefined;
  const db = await openDb();
  try {
    return await new Promise<T | undefined>((resolve, reject) => {
      const transaction = db.transaction(store, mode);
      const req = fn(transaction.objectStore(store));
      transaction.oncomplete = () => resolve(req ? req.result : undefined);
      transaction.onerror = () => reject(transaction.error ?? new Error('IndexedDB error'));
    });
  } finally {
    db.close();
  }
}

const registerKey = (tenantId: string, k: RegisterKey) =>
  [tenantId, k.kind, k.groupId ?? k.slotId, k.date].join('|');

export async function cacheRegister(tenant: CurrentTenant, k: RegisterKey, register: Register) {
  const row: CachedRegister = {
    key: registerKey(tenant.tenantId, k),
    tenantId: tenant.tenantId,
    register,
    savedAt: Date.now(),
  };
  await tx('registers', 'readwrite', (s) => s.put(row)).catch(() => undefined);
}

export async function cachedRegister(
  tenant: CurrentTenant,
  k: RegisterKey,
): Promise<{ register: Register; savedAt: number } | null> {
  const row = (await tx<CachedRegister>('registers', 'readonly', (s) =>
    s.get(registerKey(tenant.tenantId, k)),
  ).catch(() => undefined)) as CachedRegister | undefined;
  if (!row || Date.now() - row.savedAt > KEEP_MS) return null;
  return { register: row.register, savedAt: row.savedAt };
}

export async function enqueue(item: OutboxItem) {
  await tx('outbox', 'readwrite', (s) => s.put(item));
  notifyOutbox();
}

export async function outbox(tenantId: string): Promise<OutboxItem[]> {
  const all =
    ((await tx<OutboxItem[]>('outbox', 'readonly', (s) => s.getAll()).catch(() => [])) as
      OutboxItem[] | undefined) ?? [];
  return all
    .filter((i) => i.tenantId === tenantId && Date.now() - i.createdAt <= KEEP_MS)
    .sort((a, b) => a.createdAt - b.createdAt);
}

async function dropOutbox(opId: string) {
  await tx('outbox', 'readwrite', (s) => s.delete(opId)).catch(() => undefined);
}

/**
 * Removes offline data: everything (sign-out), or everything not belonging to
 * `keepTenantId` (switching organisation), and anything older than 7 days.
 */
export async function clearOfflineData(keepTenantId: string | null = null) {
  if (typeof indexedDB === 'undefined') return;
  for (const store of ['registers', 'outbox'] as const) {
    const rows =
      ((await tx<(CachedRegister | OutboxItem)[]>(store, 'readonly', (s) => s.getAll()).catch(
        () => [],
      )) as (CachedRegister | OutboxItem)[] | undefined) ?? [];
    const stale = rows.filter(
      (r) =>
        r.tenantId !== keepTenantId ||
        Date.now() - ('savedAt' in r ? r.savedAt : r.createdAt) > KEEP_MS,
    );
    if (stale.length)
      await tx(store, 'readwrite', (s) => {
        for (const r of stale) s.delete('key' in r ? r.key : r.opId);
      }).catch(() => undefined);
  }
  notifyOutbox();
}

export interface SyncReport {
  sent: { item: OutboxItem; result: SaveResult }[];
  failed: { item: OutboxItem; message: string }[];
  /** Still waiting (no connection). */
  waiting: number;
}

let syncing: Promise<SyncReport> | null = null;

/**
 * Sends waiting saves in order. A network failure stops the run (try again when
 * online); a refusal from the server removes the save and reports it.
 */
export function syncOutbox(tenant: CurrentTenant): Promise<SyncReport> {
  syncing ??= (async () => {
    const report: SyncReport = { sent: [], failed: [], waiting: 0 };
    const items = await outbox(tenant.tenantId);
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      try {
        const result = await regionApi<SaveResult>(tenant, '/v1/attendance/sessions', {
          method: 'PUT',
          body: item.body,
        });
        await dropOutbox(item.opId);
        report.sent.push({ item, result });
      } catch (e) {
        if (e instanceof ApiError && e.status > 0 && e.status !== 401 && e.status < 500) {
          await dropOutbox(item.opId);
          report.failed.push({ item, message: e.message });
          continue;
        }
        await tx('outbox', 'readwrite', (s) =>
          s.put({ ...item, attempts: item.attempts + 1, lastError: (e as Error).message }),
        ).catch(() => undefined);
        report.waiting = items.length - i;
        break;
      }
    }
    notifyOutbox();
    return report;
  })().finally(() => {
    syncing = null;
  });
  return syncing;
}

const OUTBOX_EVENT = 'eds-outbox';
const notifyOutbox = () => {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(OUTBOX_EVENT));
};

/** How many saves are waiting to be sent for this organisation. */
export function usePendingCount(tenantId: string | null) {
  const [n, setN] = useState(0);
  useEffect(() => {
    if (!tenantId) return;
    let live = true;
    const read = () => void outbox(tenantId).then((o) => live && setN(o.length));
    read();
    window.addEventListener(OUTBOX_EVENT, read);
    return () => {
      live = false;
      window.removeEventListener(OUTBOX_EVENT, read);
    };
  }, [tenantId]);
  return n;
}

/** navigator.onLine, kept current. */
export function useOnline() {
  const [online, setOnline] = useState(() =>
    typeof navigator === 'undefined' ? true : navigator.onLine,
  );
  useEffect(() => {
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    return () => {
      window.removeEventListener('online', on);
      window.removeEventListener('offline', off);
    };
  }, []);
  return online;
}

/** A network failure (no connection, server unreachable), as opposed to a refusal. */
export const isOffline = (e: unknown) =>
  !navigator.onLine || (e instanceof ApiError && (e.status === 0 || e.status >= 500));

export const newOpId = () => crypto.randomUUID();

/** Today's date in the organisation's timezone (registers follow the organisation's day). */
export const todayIn = (timeZone: string) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());

'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { use, useCallback, useEffect, useMemo, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell } from '@edusaas/ui';
import {
  cachedRegister,
  cacheRegister,
  enqueue,
  isOffline,
  newOpId,
  type Register,
  type RegisterKey,
  registerQuery,
  type SaveResult,
  type Status,
  STATUSES,
  statusLabel,
  useOnline,
} from '../../../lib/attendance';
import { describeError } from '../../../lib/errors';
import { dateText } from '../../../lib/org';
import { regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';
import { SyncStatus } from '../sync-status';
import { RecordingPanel } from './recording-panel';
import { ScanPanel } from './scan-panel';

interface Mark {
  status: Status | null;
  note: string;
}

function keyFrom(params: URLSearchParams): RegisterKey | null {
  const kind = params.get('kind');
  const date = params.get('date') ?? '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  if (kind === 'daily' && params.get('groupId'))
    return { kind, groupId: params.get('groupId')!, date };
  if (kind === 'period' && params.get('slotId'))
    return { kind, slotId: params.get('slotId')!, date };
  return null;
}

/**
 * Marking one register (ADR 0008 §4–7). Works offline once opened: the roster is kept
 * on the device and a save made without a connection waits in the outbox, to be sent
 * (once) when the device is back online.
 */
export function MarkView() {
  use(browser('Registers belong to the organisation open in this tab.'));
  const params = useSearchParams();
  const key = useMemo(() => keyFrom(new URLSearchParams(params.toString())), [params]);
  const { tenant, error: tenantError } = useTenant();
  const online = useOnline();
  const [register, setRegister] = useState<Register | null>(null);
  const [cachedAt, setCachedAt] = useState<number | null>(null);
  const [marks, setMarks] = useState<Record<string, Mark>>({});
  const [reason, setReason] = useState('');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [conflictNames, setConflictNames] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  const adopt = useCallback((r: Register) => {
    setRegister(r);
    setMarks(
      Object.fromEntries(r.students.map((s) => [s.id, { status: s.status, note: s.note ?? '' }])),
    );
  }, []);

  /** The register from the server (kept on the device), or the device's copy when offline. */
  const fetchRegister = useCallback(async (): Promise<{
    register: Register | null;
    cachedAt: number | null;
    error: string | null;
  }> => {
    if (!tenant || !key) return { register: null, cachedAt: null, error: null };
    try {
      const r = await regionApi<Register>(tenant, `/v1/attendance/register?${registerQuery(key)}`);
      await cacheRegister(tenant, key, r);
      return { register: r, cachedAt: null, error: null };
    } catch (e) {
      if (!isOffline(e)) return { register: null, cachedAt: null, error: describeError(e) };
      const c = await cachedRegister(tenant, key);
      return c
        ? { register: c.register, cachedAt: c.savedAt, error: null }
        : { register: null, cachedAt: null, error: t('offline.notCached') };
    }
  }, [tenant, key]);

  const apply = useCallback(
    (r: { register: Register | null; cachedAt: number | null; error: string | null }) => {
      if (r.register) adopt(r.register);
      setCachedAt(r.cachedAt);
      setLoadError(r.error);
    },
    [adopt],
  );
  const load = useCallback(() => fetchRegister().then(apply), [fetchRegister, apply]);

  useEffect(() => {
    let live = true;
    void fetchRegister().then((r) => live && apply(r));
    return () => {
      live = false;
    };
  }, [fetchRegister, apply]);

  if (!tenant) return null;
  if (!key)
    return (
      <PageShell title={t('attendance.mark')}>
        <Alert tone="error">{t('attendance.badLink')}</Alert>
        <Link href="/attendance">{t('attendance.title')}</Link>
      </PageShell>
    );

  const title = register
    ? register.slot
      ? t('attendance.periodTitle', {
          group: register.groupName,
          subject: register.slot.subjectName,
          period: register.slot.periodName,
        })
      : t('attendance.dailyTitle', { group: register.groupName })
    : t('attendance.mark');

  const changed = register
    ? register.students.filter((s) => {
        const m = marks[s.id];
        return m?.status && (m.status !== s.status || (m.note || null) !== (s.note || null));
      })
    : [];
  const counts = Object.fromEntries(
    STATUSES.map((st) => [st, Object.values(marks).filter((m) => m.status === st).length]),
  ) as Record<Status, number>;
  const unmarked = register ? register.students.filter((s) => !marks[s.id]?.status).length : 0;
  const blocked = !!register && (!register.canMark || !register.working || register.future);
  const needsReason = !!register?.locked;

  const save = async () => {
    if (!register || !changed.length) return;
    if (needsReason && !reason.trim()) {
      setError(t('attendance.reasonRequired'));
      return;
    }
    const body = {
      ...key,
      opId: newOpId(),
      baseVersion: register.version,
      reason: reason.trim() || null,
      records: changed.map((s) => ({
        studentId: s.id,
        status: marks[s.id]!.status!,
        note: marks[s.id]!.note.trim() || null,
      })),
    };
    const queue = async () => {
      await enqueue({
        opId: body.opId,
        tenantId: tenant.tenantId,
        apiUrl: tenant.apiUrl,
        label: `${title}, ${dateText(key.date)}`,
        body: { ...body, offline: true },
        createdAt: Date.now(),
        attempts: 0,
        lastError: null,
      });
      // Keep the device's copy in step, so reopening the register shows these marks.
      const next: Register = {
        ...register,
        students: register.students.map((s) =>
          marks[s.id]?.status
            ? { ...s, status: marks[s.id]!.status, note: marks[s.id]!.note || null }
            : s,
        ),
      };
      await cacheRegister(tenant, key, next);
      setRegister(next);
      setError(null);
      setNotice(t('offline.queued', { count: body.records.length }));
    };
    setBusy(true);
    setConflictNames([]);
    try {
      if (!navigator.onLine) {
        await queue();
        return;
      }
      const r = await regionApi<SaveResult>(tenant, '/v1/attendance/sessions', {
        method: 'PUT',
        body,
      });
      setError(null);
      setReason('');
      setNotice(
        r.status === 'change_requested'
          ? t('attendance.requestSent')
          : r.status === 'unchanged'
            ? t('attendance.nothingChanged')
            : t('attendance.saved', { count: r.applied }),
      );
      setConflictNames(
        r.conflicts.map(
          (c) =>
            `${register.students.find((s) => s.id === c.studentId)?.name ?? c.studentId}: ${t(
              'attendance.conflictKept',
              { kept: statusLabel(c.kept), yours: statusLabel(c.yours) },
            )}`,
        ),
      );
      await load();
    } catch (e) {
      if (isOffline(e)) await queue();
      else {
        setNotice(null);
        setError(describeError(e));
      }
    } finally {
      setBusy(false);
    }
  };

  // Everyone not yet marked is present; marks already made stay.
  const restPresent = () =>
    setMarks((m) =>
      Object.fromEntries(
        Object.entries(m).map(([id, v]) => [
          id,
          v.status ? v : { ...v, status: 'present' as const },
        ]),
      ),
    );

  return (
    <PageShell title={title}>
      <p>
        <Link href="/attendance">{t('attendance.title')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{title}</h1>
      {register && (
        <p>
          {dateText(register.date)}
          {register.slot && ` · ${register.slot.startsAt}–${register.slot.endsAt}`} ·{' '}
          {register.locked
            ? t('attendance.lockedSince', { at: new Date(register.locksAt).toLocaleString() })
            : t('attendance.locksAt', { at: new Date(register.locksAt).toLocaleString() })}
        </p>
      )}
      {tenantError && online && <Alert tone="error">{tenantError}</Alert>}
      <SyncStatus tenant={tenant} onSynced={() => void load()} />
      {cachedAt && (
        <Alert tone="warning">
          {t('offline.fromDevice', { at: new Date(cachedAt).toLocaleString() })}
        </Alert>
      )}
      {loadError && <Alert tone="error">{loadError}</Alert>}
      <div role="status" aria-live="polite">
        {notice && <Alert tone="success">{notice}</Alert>}
        {conflictNames.length > 0 && (
          <Alert tone="warning">
            {t('attendance.conflictsIntro')}
            <ul>
              {conflictNames.map((c) => (
                <li key={c}>{c}</li>
              ))}
            </ul>
          </Alert>
        )}
      </div>
      {error && <Alert tone="error">{error}</Alert>}

      {register && !register.canMark && <Alert tone="info">{t('attendance.viewOnly')}</Alert>}
      {register && !register.working && <Alert tone="warning">{t('attendance.notWorking')}</Alert>}
      {register && register.future && <Alert tone="warning">{t('attendance.future')}</Alert>}
      {register?.locked && register.canMark && (
        <Alert tone="warning">
          {register.canEditAfterLock
            ? t('attendance.lockedApprover')
            : t('attendance.lockedRequest')}
        </Alert>
      )}

      {register && register.canMark && !blocked && online && !register.locked && (
        <ScanPanel
          tenant={tenant}
          registerKey={key}
          onMarked={(studentId) => {
            setMarks((m) => ({
              ...m,
              [studentId]: { status: 'present', note: m[studentId]?.note ?? '' },
            }));
            void load();
          }}
        />
      )}

      {register && (
        <Card title={t('attendance.students', { count: register.students.length })}>
          <p aria-live="polite">
            {STATUSES.filter((s) => counts[s])
              .map((s) => `${statusLabel(s)}: ${counts[s]}`)
              .join(' · ')}
            {unmarked > 0 && ` · ${t('attendance.unmarkedCount', { count: unmarked })}`}
          </p>
          {register.canMark && !blocked && (
            <p style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
              <Button variant="secondary" onClick={restPresent} disabled={!unmarked}>
                {t('attendance.restPresent')}
              </Button>
            </p>
          )}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void save();
            }}
          >
            {register.students.map((s) => {
              const m = marks[s.id] ?? { status: null, note: '' };
              return (
                <fieldset
                  key={s.id}
                  disabled={!register.canMark || blocked}
                  style={{
                    border: 0,
                    borderTop: '1px solid var(--eds-color-border)',
                    padding: '8px 0',
                    margin: 0,
                  }}
                >
                  <legend style={{ fontWeight: 600, padding: 0, float: 'left', width: '100%' }}>
                    {s.rollNo && `${s.rollNo}. `}
                    {s.name}
                    {!s.inGroup && ` (${t('attendance.leftGroup')})`}
                  </legend>
                  <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', clear: 'both' }}>
                    {STATUSES.map((st) => (
                      <label
                        key={st}
                        style={{
                          display: 'inline-flex',
                          gap: 6,
                          alignItems: 'center',
                          minHeight: 44,
                        }}
                      >
                        <input
                          type="radio"
                          name={`status-${s.id}`}
                          value={st}
                          checked={m.status === st}
                          onChange={() => setMarks((x) => ({ ...x, [s.id]: { ...m, status: st } }))}
                        />
                        {statusLabel(st)}
                      </label>
                    ))}
                  </div>
                  <details>
                    <summary>
                      {m.note ? t('attendance.noteSet') : t('attendance.addNote')}
                      <span className="eds-sr-only"> {s.name}</span>
                    </summary>
                    <label style={{ display: 'grid', gap: 4 }}>
                      {t('attendance.noteFor', { name: s.name })}
                      <input
                        type="text"
                        maxLength={300}
                        value={m.note}
                        onChange={(e) =>
                          setMarks((x) => ({ ...x, [s.id]: { ...m, note: e.target.value } }))
                        }
                        style={{ font: 'inherit', minHeight: 44, padding: '4px 8px' }}
                      />
                    </label>
                  </details>
                </fieldset>
              );
            })}
            {register.canMark && !blocked && (
              <>
                {needsReason && (
                  <label style={{ display: 'grid', gap: 4, margin: '12px 0' }}>
                    <span style={{ fontWeight: 600 }}>{t('attendance.reason')}</span>
                    <textarea
                      required
                      maxLength={500}
                      rows={2}
                      value={reason}
                      onChange={(e) => setReason(e.target.value)}
                      style={{ font: 'inherit', padding: 8 }}
                    />
                  </label>
                )}
                <Button type="submit" disabled={busy || !changed.length}>
                  {register.locked && !register.canEditAfterLock
                    ? t('attendance.requestChange')
                    : online
                      ? t('attendance.save', { count: changed.length })
                      : t('offline.saveOnDevice', { count: changed.length })}
                </Button>
              </>
            )}
          </form>
        </Card>
      )}

      {register?.kind === 'period' && register.session && online && (
        <RecordingPanel
          tenant={tenant}
          sessionId={register.session.id}
          status={register.session.recordingStatus}
          onChange={() => void load()}
        />
      )}
    </PageShell>
  );
}

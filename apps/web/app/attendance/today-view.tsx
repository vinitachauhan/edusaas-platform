'use client';

import Link from 'next/link';
import { use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Card, PageShell, TextField } from '@edusaas/ui';
import { registerQuery, type Slot, todayIn } from '../../lib/attendance';
import { useResource } from '../../lib/org';
import { useTenant } from '../../lib/use-tenant';
import { SyncStatus } from './sync-status';

interface SessionState {
  id: string;
  version: number;
  marked: number;
  locked: boolean;
}
interface Today {
  date: string;
  staffId: string | null;
  daily: {
    groupId: string;
    groupName: string;
    students: number;
    working: boolean;
    session: SessionState | null;
  }[];
  periods: { slot: Slot; covering: boolean; working: boolean; session: SessionState | null }[];
}

const state = (s: SessionState | null, total?: number) =>
  !s
    ? t('attendance.notMarked')
    : s.locked
      ? t('attendance.lockedMarked', { count: s.marked })
      : total
        ? t('attendance.markedOf', { count: s.marked, total })
        : t('attendance.markedCount', { count: s.marked });

/** The registers I can mark today: my class or classes, and my lessons (ADR 0008 §3). */
export function TodayView() {
  use(browser('Attendance belongs to the organisation open in this tab.'));
  const { tenant, info, can, error: tenantError } = useTenant();
  const allowed = !!info && can('attendance.mark');
  const [picked, setDate] = useState<string | null>(null);
  const date = picked ?? (info ? todayIn(info.tenant.timezone) : '');
  const data = useResource<Today>(
    tenant,
    allowed && date ? `/v1/attendance/today?date=${date}` : null,
  );
  if (!tenant) return null;

  return (
    <PageShell title={t('attendance.title')}>
      <p>
        <Link href="/home">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('attendance.title')}</h1>
      {tenantError && <Alert tone="error">{tenantError}</Alert>}
      <SyncStatus tenant={tenant} />
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      {data.error && <Alert tone="error">{data.error}</Alert>}
      {allowed && (
        <nav
          aria-label={t('attendance.more')}
          style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}
        >
          {can('attendance.view') && (
            <Link href="/attendance/register">{t('attendance.month')}</Link>
          )}
          <Link href="/attendance/changes">{t('attendance.changes')}</Link>
          {can('tenant.settings.manage') && (
            <Link href="/attendance/settings">{t('attendance.settings')}</Link>
          )}
        </nav>
      )}
      {allowed && (
        <TextField
          label={t('attendance.date')}
          type="date"
          value={date}
          onChange={(e) => setDate(e.target.value)}
        />
      )}
      {data.data && (
        <>
          <Card title={t('attendance.daily')}>
            {!data.data.daily.length ? (
              <p>{t('attendance.noDaily')}</p>
            ) : (
              <ul>
                {data.data.daily.map((g) => (
                  <li key={g.groupId} style={{ marginBottom: 8 }}>
                    <Link
                      href={`/attendance/mark?${registerQuery({ kind: 'daily', groupId: g.groupId, date })}`}
                    >
                      {g.groupName}
                    </Link>{' '}
                    — {g.working ? state(g.session, g.students) : t('attendance.notWorking')}
                  </li>
                ))}
              </ul>
            )}
          </Card>
          <Card title={t('attendance.periods')}>
            {!data.data.periods.length ? (
              <p>
                {data.data.staffId ? t('attendance.noPeriods') : t('attendance.periodsForTeachers')}
              </p>
            ) : (
              <ul>
                {data.data.periods.map(({ slot, covering, session, working }) => (
                  <li key={slot.id} style={{ marginBottom: 8 }}>
                    <Link
                      href={`/attendance/mark?${registerQuery({ kind: 'period', slotId: slot.id, date })}`}
                    >
                      {slot.periodName} ({slot.startsAt}–{slot.endsAt}) · {slot.groupName} ·{' '}
                      {slot.subjectName}
                    </Link>
                    {covering && ` · ${t('attendance.covering')}`} —{' '}
                    {working ? state(session) : t('attendance.notWorking')}
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </>
      )}
    </PageShell>
  );
}

'use client';

import Link from 'next/link';
import { use } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Card, PageShell } from '@edusaas/ui';
import { type Status, statusLabel } from '../../../lib/attendance';
import { dateText, useResource } from '../../../lib/org';
import { useTenant } from '../../../lib/use-tenant';
import { AttendanceSummary, type Summary } from './attendance-summary';

interface Child {
  student: { id: string; name: string; groupName: string };
  from: string;
  to: string;
  summary: Summary;
  days: { date: string; status: Status }[];
  bySubject: { subjectName: string; summary: Summary }[];
}

/** Parents and students: the last 30 days for each child (or for me). */
export function MineView() {
  use(browser('Attendance belongs to the organisation open in this tab.'));
  const { tenant, info, can, error: tenantError } = useTenant();
  const allowed = !!info && can('attendance.view');
  const data = useResource<{ children: Child[] }>(tenant, allowed ? '/v1/attendance/mine' : null);
  if (!tenant) return null;

  return (
    <PageShell title={t('mine.title')}>
      <p>
        <Link href="/home">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('mine.title')}</h1>
      {(tenantError || data.error) && <Alert tone="error">{tenantError ?? data.error}</Alert>}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      {data.data && !data.data.children.length && <p>{t('mine.none')}</p>}
      {data.data?.children.map((c) => {
        const missed = c.days.filter((d) => d.status !== 'present');
        return (
          <Card key={c.student.id} title={`${c.student.name} · ${c.student.groupName}`}>
            <p>{t('mine.range', { from: dateText(c.from), to: dateText(c.to) })}</p>
            <AttendanceSummary summary={c.summary} />
            <h3>{t('mine.notPresent')}</h3>
            {!missed.length ? (
              <p>{t('mine.allPresent')}</p>
            ) : (
              <ul>
                {missed.map((d) => (
                  <li key={d.date}>
                    {dateText(d.date)}: {statusLabel(d.status)}
                  </li>
                ))}
              </ul>
            )}
            {c.bySubject.length > 0 && (
              <>
                <h3>{t('mine.bySubject')}</h3>
                <ul>
                  {c.bySubject.map((s) => (
                    <li key={s.subjectName}>
                      {s.subjectName}: {s.summary.percent === null ? '—' : `${s.summary.percent}%`}
                    </li>
                  ))}
                </ul>
              </>
            )}
          </Card>
        );
      })}
    </PageShell>
  );
}

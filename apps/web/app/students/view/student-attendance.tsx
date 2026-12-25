'use client';

import { t } from '@edusaas/i18n';
import { Alert, Card } from '@edusaas/ui';
import { type Status, statusLabel } from '../../../lib/attendance';
import { dateText, useResource } from '../../../lib/org';
import type { CurrentTenant } from '../../../lib/tenant';
import { AttendanceSummary, type Summary } from '../../attendance/mine/attendance-summary';

interface Report {
  from: string;
  to: string;
  summary: Summary;
  days: { date: string; status: Status; note?: string | null }[];
  bySubject: { subjectName: string; summary: Summary }[];
}

/** The last 90 days on the student's profile: summary, days not present, by subject. */
export function StudentAttendance({
  tenant,
  studentId,
}: {
  tenant: CurrentTenant;
  studentId: string;
}) {
  const r = useResource<Report>(tenant, `/v1/students/${studentId}/attendance`);
  const missed = r.data?.days.filter((d) => d.status !== 'present') ?? [];
  return (
    <Card title={t('studentAtt.title')}>
      {r.error && <Alert tone="error">{r.error}</Alert>}
      {r.data && (
        <>
          <p>{t('mine.range', { from: dateText(r.data.from), to: dateText(r.data.to) })}</p>
          <AttendanceSummary summary={r.data.summary} />
          {missed.length > 0 && (
            <table className="eds-table">
              <caption>{t('mine.notPresent')}</caption>
              <thead>
                <tr>
                  <th scope="col">{t('attendance.date')}</th>
                  <th scope="col">{t('studentAtt.status')}</th>
                  <th scope="col">{t('studentAtt.note')}</th>
                </tr>
              </thead>
              <tbody>
                {missed.slice(0, 30).map((d) => (
                  <tr key={d.date}>
                    <td>{dateText(d.date)}</td>
                    <td>{statusLabel(d.status)}</td>
                    <td>{d.note ?? ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {r.data.bySubject.length > 0 && (
            <>
              <h3>{t('mine.bySubject')}</h3>
              <ul>
                {r.data.bySubject.map((s) => (
                  <li key={s.subjectName}>
                    {s.subjectName}: {s.summary.percent === null ? '—' : `${s.summary.percent}%`}
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
    </Card>
  );
}

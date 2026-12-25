'use client';

import Link from 'next/link';
import { use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Card, PageShell, SelectField, TextField } from '@edusaas/ui';
import { type Status, statusLabel, statusLetter, todayIn } from '../../../lib/attendance';
import { groupOptions, useResource, useStructure } from '../../../lib/org';
import { useTenant } from '../../../lib/use-tenant';

interface Summary {
  total: number;
  present: number;
  absent: number;
  late: number;
  half_day: number;
  excused: number;
  percent: number | null;
}
interface Month {
  groupName: string;
  month: string;
  dates: string[];
  students: {
    id: string;
    name: string;
    rollNo: string | null;
    marks: Record<string, Status>;
    summary: Summary;
  }[];
}

/** A month of daily registers for one group, with each student's totals. */
export function MonthView() {
  use(browser('Registers belong to the organisation open in this tab.'));
  const { tenant, info, can, error: tenantError } = useTenant();
  const allowed = !!info && can('attendance.view');
  const { structure } = useStructure(tenant, allowed);
  const [groupId, setGroupId] = useState('');
  const [picked, setMonth] = useState<string | null>(null);
  const month = picked ?? (info ? todayIn(info.tenant.timezone).slice(0, 7) : '');
  const data = useResource<Month>(
    tenant,
    allowed && groupId && month ? `/v1/attendance/month?groupId=${groupId}&month=${month}` : null,
  );
  if (!tenant) return null;

  return (
    <PageShell title={t('attendance.month')}>
      <p>
        <Link href="/attendance">{t('attendance.title')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('attendance.month')}</h1>
      {(tenantError || data.error) && <Alert tone="error">{tenantError ?? data.error}</Alert>}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      {allowed && (
        <Card title={t('attendance.choose')}>
          <SelectField
            label={t('timetable.group')}
            value={groupId}
            onChange={(e) => setGroupId(e.target.value)}
            options={[{ value: '', label: t('common.choose') }, ...groupOptions(structure)]}
          />
          <TextField
            label={t('attendance.monthField')}
            type="month"
            value={month}
            onChange={(e) => setMonth(e.target.value)}
          />
        </Card>
      )}
      {data.data && (
        <Card title={`${data.data.groupName} · ${data.data.month}`}>
          <p>{t('attendance.legend')}</p>
          {!data.data.dates.length ? (
            <p>{t('attendance.noRegisters')}</p>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table className="eds-table">
                <caption className="eds-sr-only">
                  {data.data.groupName} · {data.data.month}
                </caption>
                <thead>
                  <tr>
                    <th scope="col">{t('attendance.student')}</th>
                    {data.data.dates.map((d) => (
                      <th key={d} scope="col">
                        {Number(d.slice(8, 10))}
                      </th>
                    ))}
                    <th scope="col">{t('attendance.percent')}</th>
                  </tr>
                </thead>
                <tbody>
                  {data.data.students.map((s) => (
                    <tr key={s.id}>
                      <th scope="row">
                        {s.rollNo && `${s.rollNo}. `}
                        {s.name}
                      </th>
                      {data.data!.dates.map((d) => {
                        const m = s.marks[d];
                        return (
                          <td key={d}>
                            {m ? (
                              <abbr title={statusLabel(m)}>
                                <span aria-hidden="true">{statusLetter[m]}</span>
                                <span className="eds-sr-only">{statusLabel(m)}</span>
                              </abbr>
                            ) : (
                              <span aria-label={statusLabel(null)}>·</span>
                            )}
                          </td>
                        );
                      })}
                      <td>{s.summary.percent === null ? '—' : `${s.summary.percent}%`}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}
    </PageShell>
  );
}

'use client';

import Link from 'next/link';
import { use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, TextField } from '@edusaas/ui';
import { clock, type Day, type DayStatus, statusLabel, type Summary } from '../../../lib/hr';
import { useAction, useResource } from '../../../lib/org';
import { regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';
import { TableRegion } from '../parts';

interface Register {
  date: string;
  staff: {
    staffId: string;
    name: string;
    employeeNo: string | null;
    designation: string | null;
    record: Day | null;
    canMark: boolean;
  }[];
  summary: Summary;
}

const MANUAL: DayStatus[] = ['present', 'late', 'half_day', 'absent'];

/** The day's staff register; manual marks replace app records and are audited (ADR 0013 §1). */
export function RegisterView() {
  use(browser('Staff attendance belongs to the organisation open in this tab.'));
  const { tenant, info, can, hasModule, error: tenantError } = useTenant();
  const allowed = !!info && can('hr.staff_attendance.view') && hasModule('hr');
  const [date, setDate] = useState('');
  const reg = useResource<Register>(
    tenant,
    allowed ? `/v1/hr/attendance${date ? `?date=${date}` : ''}` : null,
  );
  const [marks, setMarks] = useState<Record<string, DayStatus | ''>>({});
  const { notice, error, busy, run } = useAction();
  if (!tenant) return null;
  const d = reg.data;

  const save = () => {
    const entries = Object.entries(marks)
      .filter(([, s]) => s)
      .map(([staffId, status]) => ({ staffId, status }));
    if (!entries.length || !d) return;
    void run(
      () =>
        regionApi<{ saved: number; skipped: unknown[] }>(tenant, '/v1/hr/attendance', {
          method: 'PUT',
          body: { date: d.date, entries },
        }),
      undefined,
      async () => {
        setMarks({});
        await reg.reload();
      },
    );
  };

  return (
    <PageShell title={t('hr.registerTitle')}>
      <p>
        <Link href="/hr">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('hr.registerTitle')}</h1>
      {(tenantError || reg.error) && <Alert tone="error">{tenantError ?? reg.error}</Alert>}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div aria-live="polite">{notice && <Alert tone="success">{notice}</Alert>}</div>
      {error && <Alert tone="error">{error}</Alert>}
      {d && (
        <Card>
          <TextField
            label={t('hr.date')}
            type="date"
            value={date || d.date}
            onChange={(e) => {
              setMarks({});
              setDate(e.target.value);
            }}
            style={{ maxWidth: 220 }}
          />
          <p>{t('hr.summary', { ...d.summary })}</p>
          {!d.staff.length ? (
            <p>{t('hr.noStaff')}</p>
          ) : (
            <TableRegion label={t('hr.registerTitle')}>
              <thead>
                <tr>
                  <th scope="col">{t('hr.name')}</th>
                  <th scope="col">{t('hr.status')}</th>
                  <th scope="col">{t('hr.in')}</th>
                  <th scope="col">{t('hr.out')}</th>
                  <th scope="col">{t('hr.mark')}</th>
                </tr>
              </thead>
              <tbody>
                {d.staff.map((s) => (
                  <tr key={s.staffId}>
                    <td>
                      {can('hr.manage') ? (
                        <Link href={`/hr/staff?id=${s.staffId}`}>{s.name}</Link>
                      ) : (
                        s.name
                      )}
                      {s.designation && (
                        <div style={{ color: 'var(--eds-color-text-muted)', fontSize: 14 }}>
                          {s.designation}
                        </div>
                      )}
                    </td>
                    <td>
                      {s.record ? statusLabel(s.record.status) : t('hr.notMarked')}
                      {s.record && ` · ${t(`hr.src.${s.record.source}` as 'hr.src.app')}`}
                      {s.record?.outsideGeofence && ` · ${t('hr.outside')}`}
                      {s.record?.note && ` · ${s.record.note}`}
                    </td>
                    <td>{clock(s.record?.checkInAt ?? null)}</td>
                    <td>{clock(s.record?.checkOutAt ?? null)}</td>
                    <td>
                      {s.canMark && (
                        <select
                          aria-label={`${t('hr.mark')}: ${s.name}`}
                          value={marks[s.staffId] ?? ''}
                          onChange={(e) =>
                            setMarks({ ...marks, [s.staffId]: e.target.value as DayStatus })
                          }
                          style={{ font: 'inherit', minHeight: 44 }}
                        >
                          <option value="">{t('hr.unchanged')}</option>
                          {MANUAL.map((m) => (
                            <option key={m} value={m}>
                              {statusLabel(m)}
                            </option>
                          ))}
                        </select>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </TableRegion>
          )}
          {d.staff.some((s) => s.canMark) && (
            <p style={{ marginTop: 16 }}>
              <Button disabled={busy || !Object.values(marks).some(Boolean)} onClick={save}>
                {t('hr.save')}
              </Button>
            </p>
          )}
        </Card>
      )}
    </PageShell>
  );
}

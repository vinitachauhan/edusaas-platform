'use client';

import Link from 'next/link';
import { type FormEvent, use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextAreaField, TextField } from '@edusaas/ui';
import {
  clock,
  currentPosition,
  hours,
  leaveLabel,
  type MyHr,
  type Payslip,
  type PayslipRow,
  statusLabel,
} from '../../lib/hr';
import { money } from '../../lib/money';
import { dateText, downloadFile, useAction, useResource } from '../../lib/org';
import { regionApi } from '../../lib/tenant';
import { useTenant } from '../../lib/use-tenant';
import { PayslipCard, TableRegion } from './parts';

/** My HR (ADR 0013): check-in, my month, leave, payslips and appraisals. */
export function HrView() {
  use(browser('HR belongs to the organisation open in this tab.'));
  const { tenant, info, can, hasModule, error: tenantError } = useTenant();
  const hr = !!info && can('hr.staff_attendance.view') && hasModule('hr');
  const pays = !!info && can('payroll.view') && hasModule('payroll');
  const [month, setMonth] = useState('');
  const me = useResource<MyHr>(tenant, hr ? `/v1/hr/me${month ? `?month=${month}` : ''}` : null);
  const slips = useResource<{ payslips: PayslipRow[] }>(tenant, pays ? '/v1/payroll/me' : null);
  const { notice, error, busy, run } = useAction();
  const [slip, setSlip] = useState<Payslip | null>(null);
  const [leave, setLeave] = useState({ typeId: '', from: '', to: '', halfDay: false, reason: '' });
  const [comments, setComments] = useState<Record<string, string>>({});
  if (!tenant) return null;
  const d = me.data;

  const mark = (kind: 'check-in' | 'check-out') =>
    void run(
      async () => {
        const location = await currentPosition();
        const r = await regionApi<{ checkInAt: string | null; checkOutAt: string | null }>(
          tenant,
          `/v1/hr/${kind}`,
          { method: 'POST', body: { location } },
        );
        return { r, located: !!location };
      },
      undefined,
      () => me.reload(),
    );

  const request = (e: FormEvent) => {
    e.preventDefault();
    void run(
      () =>
        regionApi<{ days: number }>(tenant, '/v1/hr/leave/requests', {
          method: 'POST',
          body: {
            leaveTypeId: leave.typeId || d?.balances[0]?.typeId,
            startsOn: leave.from,
            endsOn: leave.halfDay ? leave.from : leave.to || leave.from,
            halfDay: leave.halfDay,
            reason: leave.reason || undefined,
          },
        }),
      undefined,
      async () => {
        setLeave({ typeId: leave.typeId, from: '', to: '', halfDay: false, reason: '' });
        await me.reload();
      },
    );
  };

  const cancel = (id: string) =>
    void run(
      () => regionApi(tenant, `/v1/hr/leave/requests/${id}/cancel`, { method: 'POST' }),
      t('hr.cancelled'),
      () => me.reload(),
    );

  const acknowledge = (id: string) =>
    void run(
      () =>
        regionApi(tenant, `/v1/hr/appraisals/${id}/acknowledge`, {
          method: 'POST',
          body: { comment: comments[id] || undefined },
        }),
      t('hr.acknowledged'),
      () => me.reload(),
    );

  const open = (id: string) =>
    void run(() => regionApi<Payslip>(tenant, `/v1/payroll/payslips/${id}`), undefined, setSlip);

  const pdf = (s: { id: string; period: string }) =>
    void run(() =>
      downloadFile(tenant, `/v1/payroll/payslips/${s.id}/pdf`, `payslip-${s.period}.pdf`),
    );

  const today = d?.today;
  const selectedType = d?.balances.find(
    (b) => b.typeId === (leave.typeId || d.balances[0]?.typeId),
  );

  return (
    <PageShell title={t('hr.title')}>
      <p>
        <Link href="/home">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('hr.title')}</h1>
      {(tenantError || me.error) && <Alert tone="error">{tenantError ?? me.error}</Alert>}
      {info && !hr && !pays && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div aria-live="polite">{notice && <Alert tone="success">{notice}</Alert>}</div>
      {error && <Alert tone="error">{error}</Alert>}

      <ManagerLinks can={can} hasModule={hasModule} />

      {d && today && (
        <Card title={t('hr.today')}>
          <p style={{ marginTop: 0 }}>
            {dateText(today.date)}
            {' · '}
            {today.record ? statusLabel(today.record.status) : t('hr.notMarked')}
            {today.record?.lateMinutes
              ? ` · ${t('hr.lateBy', { minutes: today.record.lateMinutes })}`
              : ''}
            {today.record?.outsideGeofence ? ` · ${t('hr.outside')}` : ''}
          </p>
          {today.record?.checkInAt && (
            <p>
              {t('hr.checkedIn', { time: clock(today.record.checkInAt) })}
              {today.record.checkOutAt &&
                ` ${t('hr.checkedOut', { time: clock(today.record.checkOutAt) })}`}
            </p>
          )}
          <p style={{ color: 'var(--eds-color-text-muted)' }}>
            {d.shift
              ? t('hr.shift', {
                  name: d.shift.name,
                  from: d.shift.startsAt,
                  to: d.shift.endsAt,
                  grace: d.shift.graceMinutes,
                })
              : t('hr.noShift')}
            {d.geofence && (
              <>
                <br />
                {t(d.geofence.mode === 'require' ? 'hr.geofenceRequire' : 'hr.geofenceFlag', {
                  radius: d.geofence.radiusM,
                })}
              </>
            )}
          </p>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {today.canCheckIn && (
              <Button disabled={busy} onClick={() => mark('check-in')}>
                {t('hr.checkIn')}
              </Button>
            )}
            {today.canCheckOut && (
              <Button variant="secondary" disabled={busy} onClick={() => mark('check-out')}>
                {t('hr.checkOut')}
              </Button>
            )}
          </div>
        </Card>
      )}

      {d && (
        <Card title={t('hr.month')}>
          <TextField
            label={t('hr.monthLabel')}
            type="month"
            value={month || d.month.period}
            onChange={(e) => setMonth(e.target.value)}
            style={{ maxWidth: 220 }}
          />
          <p>{t('hr.summary', { ...d.month.summary })}</p>
          {!d.month.days.length ? (
            <p>{t('hr.noDays')}</p>
          ) : (
            <TableRegion label={t('hr.month')}>
              <thead>
                <tr>
                  <th scope="col">{t('hr.date')}</th>
                  <th scope="col">{t('hr.status')}</th>
                  <th scope="col">{t('hr.in')}</th>
                  <th scope="col">{t('hr.out')}</th>
                  <th scope="col">{t('hr.worked')}</th>
                </tr>
              </thead>
              <tbody>
                {d.month.days.map((x) => (
                  <tr key={x.date}>
                    <td>{dateText(x.date)}</td>
                    <td>
                      {statusLabel(x.status)}
                      {x.lateMinutes > 0 && ` (${t('hr.lateBy', { minutes: x.lateMinutes })})`}
                      {x.outsideGeofence && ` · ${t('hr.outside')}`}
                    </td>
                    <td>{clock(x.checkInAt)}</td>
                    <td>{clock(x.checkOutAt)}</td>
                    <td>{hours(x.workedMinutes)}</td>
                  </tr>
                ))}
              </tbody>
            </TableRegion>
          )}
        </Card>
      )}

      {d && (
        <Card title={t('hr.balances')}>
          <p style={{ marginTop: 0 }}>{t('hr.leaveYear', { date: dateText(d.leaveYearStart) })}</p>
          <TableRegion label={t('hr.balances')}>
            <thead>
              <tr>
                <th scope="col">{t('hr.type')}</th>
                <th scope="col">{t('hr.available')}</th>
                <th scope="col">{t('hr.used')}</th>
                <th scope="col">{t('hr.pending')}</th>
              </tr>
            </thead>
            <tbody>
              {d.balances.map((b) => (
                <tr key={b.typeId}>
                  <td>{b.name}</td>
                  <td>{b.paid ? b.available : t('hr.unpaid')}</td>
                  <td>{b.used ?? '–'}</td>
                  <td>{b.pending}</td>
                </tr>
              ))}
            </tbody>
          </TableRegion>
          {can('hr.leave.request') && d.balances.length > 0 && (
            <form onSubmit={request} style={{ marginTop: 16 }}>
              <h3 style={{ fontSize: 18 }}>{t('hr.requestLeave')}</h3>
              <SelectField
                label={t('hr.type')}
                value={leave.typeId || d.balances[0]!.typeId}
                onChange={(e) => setLeave({ ...leave, typeId: e.target.value, halfDay: false })}
                options={d.balances.map((b) => ({ value: b.typeId, label: b.name }))}
              />
              <TextField
                label={t('hr.from')}
                type="date"
                required
                value={leave.from}
                onChange={(e) => setLeave({ ...leave, from: e.target.value })}
              />
              {!leave.halfDay && (
                <TextField
                  label={t('hr.to')}
                  type="date"
                  value={leave.to}
                  min={leave.from || undefined}
                  onChange={(e) => setLeave({ ...leave, to: e.target.value })}
                />
              )}
              {selectedType?.allowHalfDay && (
                <label style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 16 }}>
                  <input
                    type="checkbox"
                    checked={leave.halfDay}
                    onChange={(e) => setLeave({ ...leave, halfDay: e.target.checked })}
                  />
                  {t('hr.halfDay')}
                </label>
              )}
              <TextField
                label={t('hr.reason')}
                value={leave.reason}
                maxLength={500}
                onChange={(e) => setLeave({ ...leave, reason: e.target.value })}
              />
              <Button type="submit" disabled={busy || !leave.from}>
                {t('hr.send')}
              </Button>
            </form>
          )}
        </Card>
      )}

      {d && (
        <Card title={t('hr.myRequests')}>
          {!d.requests.length ? (
            <p>{t('hr.noRequests')}</p>
          ) : (
            <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
              {d.requests.map((r) => (
                <li
                  key={r.id}
                  style={{ padding: '8px 0', borderBottom: '1px solid var(--eds-color-border)' }}
                >
                  <strong>{r.type}</strong>: {dateText(r.startsOn)}
                  {r.endsOn !== r.startsOn && ` – ${dateText(r.endsOn)}`} ({r.days}{' '}
                  {t('hr.days').toLowerCase()}) · {leaveLabel(r.status)}
                  {r.decisionNote && ` · ${r.decisionNote}`}
                  {r.status === 'pending' && (
                    <>
                      {' '}
                      <Button variant="secondary" disabled={busy} onClick={() => cancel(r.id)}>
                        {t('hr.cancel')}
                      </Button>
                    </>
                  )}
                </li>
              ))}
            </ul>
          )}
        </Card>
      )}

      {pays && (
        <Card title={t('hr.payslips')}>
          {slips.error && <Alert tone="error">{slips.error}</Alert>}
          {slips.data && !slips.data.payslips.length && <p>{t('hr.noPayslips')}</p>}
          {!!slips.data?.payslips.length && (
            <TableRegion label={t('hr.payslips')}>
              <thead>
                <tr>
                  <th scope="col">{t('payroll.month')}</th>
                  <th scope="col">{t('payroll.gross')}</th>
                  <th scope="col">{t('payroll.net')}</th>
                  <th scope="col">
                    <span className="eds-sr-only">{t('payroll.view')}</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {slips.data.payslips.map((s) => (
                  <tr key={s.id}>
                    <td>{s.period}</td>
                    <td>{money(s.grossMinor, s.currency)}</td>
                    <td>{money(s.netMinor, s.currency)}</td>
                    <td style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                      <Button
                        variant="secondary"
                        disabled={busy}
                        onClick={() => open(s.id)}
                        aria-label={`${t('payroll.view')} ${s.period}`}
                      >
                        {t('payroll.view')}
                      </Button>
                      <Button
                        variant="secondary"
                        disabled={busy}
                        onClick={() => pdf(s)}
                        aria-label={`${t('payroll.pdf')} ${s.period}`}
                      >
                        {t('payroll.pdf')}
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </TableRegion>
          )}
        </Card>
      )}
      {slip && <PayslipCard slip={slip} onClose={() => setSlip(null)} onPdf={() => pdf(slip)} />}

      {d && (
        <Card title={t('hr.appraisals')}>
          {!d.appraisals.length && <p>{t('hr.noAppraisals')}</p>}
          {d.appraisals.map((a) => (
            <article
              key={a.id}
              style={{ borderBottom: '1px solid var(--eds-color-border)', paddingBottom: 12 }}
            >
              <h3 style={{ fontSize: 18 }}>
                {a.period} · {t(`hr.ap.${a.status}` as 'hr.ap.draft')}
              </h3>
              <p>
                {t('hr.reviewer')}: {a.reviewer}
                {a.rating !== null &&
                  ` · ${t('hr.rating')}: ${t('hr.ratingOf', { rating: a.rating })}`}
              </p>
              {a.strengths && (
                <p>
                  <strong>{t('hr.strengths')}:</strong> {a.strengths}
                </p>
              )}
              {a.improvements && (
                <p>
                  <strong>{t('hr.improvements')}:</strong> {a.improvements}
                </p>
              )}
              {a.goals && (
                <p>
                  <strong>{t('hr.goals')}:</strong> {a.goals}
                </p>
              )}
              {a.staffComment && (
                <p>
                  <strong>{t('hr.staffComment')}:</strong> {a.staffComment}
                </p>
              )}
              {a.status === 'shared' && (
                <>
                  <TextAreaField
                    label={t('hr.comment')}
                    value={comments[a.id] ?? ''}
                    maxLength={2000}
                    onChange={(e) => setComments({ ...comments, [a.id]: e.target.value })}
                  />
                  <Button disabled={busy} onClick={() => acknowledge(a.id)}>
                    {t('hr.acknowledge')}
                  </Button>
                </>
              )}
            </article>
          ))}
        </Card>
      )}
    </PageShell>
  );
}

function ManagerLinks({
  can,
  hasModule,
}: {
  can: (p: string) => boolean;
  hasModule: (m: string) => boolean;
}) {
  const links = [
    (can('hr.leave.approve') || can('hr.manage')) && hasModule('hr') && (
      <Link key="att" href="/hr/attendance">
        {t('home.staffAttendance')}
      </Link>
    ),
    can('hr.leave.approve') && hasModule('hr') && (
      <Link key="leave" href="/hr/leave">
        {t('home.leaveApprovals')}
      </Link>
    ),
    can('hr.manage') && hasModule('hr') && (
      <Link key="settings" href="/hr/settings">
        {t('home.hrSettings')}
      </Link>
    ),
    can('payroll.run') && hasModule('payroll') && (
      <Link key="payroll" href="/payroll">
        {t('home.payroll')}
      </Link>
    ),
  ].filter(Boolean);
  if (!links.length) return null;
  return (
    <nav
      aria-label={t('hr.manage')}
      style={{ display: 'flex', gap: 16, flexWrap: 'wrap', marginBottom: 16 }}
    >
      {links}
    </nav>
  );
}

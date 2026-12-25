'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { use, useEffect, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell } from '@edusaas/ui';
import { type Payslip, runLabel, type RunSummary } from '../../../lib/hr';
import { money } from '../../../lib/money';
import { downloadFile, useAction, useResource } from '../../../lib/org';
import { regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';
import { PayslipCard, TableRegion } from '../../hr/parts';

interface RunDetail {
  run: RunSummary;
  exceptions: { staffId: string; name: string; reason: string; detail?: string }[];
  error: string | null;
  payslips: {
    id: string;
    staffId: string;
    name: string;
    employeeNo: string | null;
    status: string;
    lopDays: number;
    grossMinor: number;
    statutoryMinor: number;
    otherDeductionsMinor: number;
    netMinor: number;
    payout: { status: string; failureReason: string | null } | null;
  }[];
  can: { compute: boolean; approve: boolean; pay: boolean; cancel: boolean };
}

/** One payroll run: compute in the background, approve (second person), pay (ADR 0013 §4). */
export function RunView() {
  use(browser('Payroll belongs to the organisation open in this tab.'));
  const id = useSearchParams().get('id') ?? '';
  const { tenant, info, can, hasModule, error: tenantError } = useTenant();
  const allowed = !!info && !!id && can('payroll.run') && hasModule('payroll');
  const r = useResource<RunDetail>(tenant, allowed ? `/v1/payroll/runs/${id}` : null);
  const { notice, error, busy, run } = useAction();
  const [slip, setSlip] = useState<Payslip | null>(null);
  const computing = r.data?.run.status === 'computing';
  const { reload } = r;

  // While the job runs, look again every few seconds.
  useEffect(() => {
    if (!computing) return;
    const timer = setInterval(() => void reload(), 3000);
    return () => clearInterval(timer);
  }, [computing, reload]);

  if (!tenant) return null;
  const d = r.data;
  const m = (v: number) => money(v, d?.run.currency ?? 'INR');

  const act = (action: 'compute' | 'approve' | 'pay' | 'cancel') =>
    void run(
      () => regionApi(tenant, `/v1/payroll/runs/${id}/${action}`, { method: 'POST' }),
      undefined,
      () => reload(),
    );
  const resend = (payslipId: string) =>
    void run(
      () => regionApi(tenant, `/v1/payroll/payslips/${payslipId}/resend`, { method: 'POST' }),
      undefined,
      () => reload(),
    );
  const open = (sid: string) =>
    void run(() => regionApi<Payslip>(tenant, `/v1/payroll/payslips/${sid}`), undefined, setSlip);
  const pdf = (s: { id: string; period: string }) =>
    void run(() =>
      downloadFile(tenant, `/v1/payroll/payslips/${s.id}/pdf`, `payslip-${s.period}.pdf`),
    );

  return (
    <PageShell title={d ? t('payroll.runTitle', { month: d.run.period }) : t('payroll.title')}>
      <p>
        <Link href="/payroll">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>
        {d ? t('payroll.runTitle', { month: d.run.period }) : t('payroll.title')}
      </h1>
      {(tenantError || r.error) && <Alert tone="error">{tenantError ?? r.error}</Alert>}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div aria-live="polite">
        {notice && <Alert tone="success">{notice}</Alert>}
        {computing && <Alert tone="info">{t('payroll.computingNow')}</Alert>}
      </div>
      {error && <Alert tone="error">{error}</Alert>}
      {d?.error && <Alert tone="error">{d.error}</Alert>}

      {d && (
        <Card>
          <dl
            style={{
              display: 'grid',
              gridTemplateColumns: 'minmax(0, max-content) minmax(0, 1fr)',
              gap: '4px 16px',
              margin: 0,
            }}
          >
            <dt>{t('payroll.status')}</dt>
            <dd style={{ margin: 0 }}>{runLabel(d.run.status)}</dd>
            <dt>{t('payroll.scope')}</dt>
            <dd style={{ margin: 0 }}>{d.run.branchName ?? t('payroll.wholeOrg')}</dd>
            <dt>{t('payroll.staff')}</dt>
            <dd style={{ margin: 0 }}>{d.run.staffCount}</dd>
            <dt>{t('payroll.gross')}</dt>
            <dd style={{ margin: 0 }}>{m(d.run.grossMinor)}</dd>
            <dt>{t('payroll.statutory')}</dt>
            <dd style={{ margin: 0 }}>{m(d.run.statutoryMinor)}</dd>
            <dt>{t('payroll.otherDeductions')}</dt>
            <dd style={{ margin: 0 }}>{m(d.run.otherDeductionsMinor)}</dd>
            <dt>{t('payroll.net')}</dt>
            <dd style={{ margin: 0 }}>{m(d.run.netMinor)}</dd>
            <dt>{t('payroll.employer')}</dt>
            <dd style={{ margin: 0 }}>{m(d.run.employerMinor)}</dd>
          </dl>
          {d.run.provider && <p>{t('payroll.providerNote', { provider: d.run.provider })}</p>}
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 12 }}>
            {d.can.compute && (
              <Button disabled={busy} onClick={() => act('compute')}>
                {d.run.status === 'computed' ? t('payroll.recompute') : t('payroll.compute')}
              </Button>
            )}
            {d.can.approve && (
              <Button disabled={busy} onClick={() => act('approve')}>
                {t('payroll.approve')}
              </Button>
            )}
            {d.can.pay && (
              <Button disabled={busy} onClick={() => act('pay')}>
                {t('payroll.pay')}
              </Button>
            )}
            {d.can.cancel && (
              <Button variant="danger" disabled={busy} onClick={() => act('cancel')}>
                {t('payroll.cancelRun')}
              </Button>
            )}
          </div>
          {d.run.status === 'computed' && (
            <p style={{ color: 'var(--eds-color-text-muted)' }}>{t('payroll.approveHint')}</p>
          )}
          {d.can.pay && (
            <p style={{ color: 'var(--eds-color-text-muted)' }}>{t('payroll.payHint')}</p>
          )}
        </Card>
      )}

      {d && d.exceptions.length > 0 && (
        <Card title={t('payroll.exceptions')}>
          <ul>
            {d.exceptions.map((e) => (
              <li key={e.staffId}>
                <Link href={`/hr/staff?id=${e.staffId}`}>{e.name}</Link>:{' '}
                {t(`payroll.ex.${e.reason}` as 'payroll.ex.no_structure')}
                {e.detail && ` (${e.detail})`}
              </li>
            ))}
          </ul>
        </Card>
      )}

      {d && d.payslips.length > 0 && (
        <Card title={t('payroll.payslipsTitle')}>
          <TableRegion label={t('payroll.payslipsTitle')}>
            <thead>
              <tr>
                <th scope="col">{t('hr.name')}</th>
                <th scope="col">{t('payroll.lop')}</th>
                <th scope="col">{t('payroll.gross')}</th>
                <th scope="col">{t('payroll.statutory')}</th>
                <th scope="col">{t('payroll.net')}</th>
                <th scope="col">{t('payroll.payout')}</th>
              </tr>
            </thead>
            <tbody>
              {d.payslips.map((s) => (
                <tr key={s.id}>
                  <td>
                    <Button
                      variant="secondary"
                      disabled={busy}
                      onClick={() => open(s.id)}
                      aria-label={`${t('payroll.view')}: ${s.name}`}
                    >
                      {s.name}
                    </Button>
                  </td>
                  <td>{s.lopDays}</td>
                  <td>{m(s.grossMinor)}</td>
                  <td>{m(s.statutoryMinor)}</td>
                  <td>{m(s.netMinor)}</td>
                  <td>
                    {s.payout?.status ?? '–'}
                    {s.payout?.failureReason && ` · ${s.payout.failureReason}`}
                    {s.payout?.status === 'failed' && d.run.status === 'paying' && (
                      <>
                        {' '}
                        <Button variant="secondary" disabled={busy} onClick={() => resend(s.id)}>
                          {t('payroll.resend')}
                        </Button>
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </TableRegion>
        </Card>
      )}
      {slip && <PayslipCard slip={slip} onClose={() => setSlip(null)} onPdf={() => pdf(slip)} />}
    </PageShell>
  );
}

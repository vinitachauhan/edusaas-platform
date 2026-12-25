'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type FormEvent, use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextField } from '@edusaas/ui';
import { runLabel, type RunSummary } from '../../lib/hr';
import { money } from '../../lib/money';
import { useAction, useResource } from '../../lib/org';
import { regionApi } from '../../lib/tenant';
import { useTenant } from '../../lib/use-tenant';
import { TableRegion } from '../hr/parts';

interface Runs {
  provider: 'simulated' | 'none';
  tenantWide: boolean;
  branches: { id: string; name: string }[];
  runs: RunSummary[];
}

interface SetupRow {
  staffId: string;
  name: string;
  employeeNo: string | null;
  designation: string | null;
  profile: { payMode: string; accountLast4: string | null } | null;
  structure: { effectiveFrom: string; monthlyGrossMinor: number } | null;
}

const lastMonth = () => {
  const d = new Date();
  d.setDate(1);
  d.setMonth(d.getMonth() - 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
};

/** Payroll runs and staff pay set-up (ADR 0013 §3, §4). */
export function PayrollView() {
  use(browser('Payroll belongs to the organisation open in this tab.'));
  const router = useRouter();
  const { tenant, info, can, hasModule, error: tenantError } = useTenant();
  const runs = !!info && can('payroll.run') && hasModule('payroll');
  const manage = !!info && can('payroll.manage') && hasModule('payroll');
  const list = useResource<Runs>(tenant, runs ? '/v1/payroll/runs' : null);
  const setup = useResource<{ currency: string; staff: SetupRow[] }>(
    tenant,
    manage ? '/v1/payroll/staff' : null,
  );
  const [form, setForm] = useState({ month: lastMonth(), branchId: '' });
  const { notice, error, busy, run } = useAction();
  if (!tenant) return null;
  const d = list.data;

  const create = (e: FormEvent) => {
    e.preventDefault();
    void run(
      () =>
        regionApi<{ id: string }>(tenant, '/v1/payroll/runs', {
          method: 'POST',
          body: {
            month: form.month,
            branchId: form.branchId || (d?.tenantWide ? null : d?.branches[0]?.id),
          },
        }),
      undefined,
      (r) => router.push(`/payroll/run?id=${r.id}`),
    );
  };

  const scopes = d
    ? [
        ...(d.tenantWide ? [{ value: '', label: t('payroll.wholeOrg') }] : []),
        ...d.branches.map((b) => ({ value: b.id, label: b.name })),
      ]
    : [];

  return (
    <PageShell title={t('payroll.title')}>
      <p>
        <Link href="/home">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('payroll.title')}</h1>
      {(tenantError || list.error || setup.error) && (
        <Alert tone="error">{tenantError ?? list.error ?? setup.error}</Alert>
      )}
      {info && !runs && !manage && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div aria-live="polite">{notice && <Alert tone="success">{notice}</Alert>}</div>
      {error && <Alert tone="error">{error}</Alert>}
      {d?.provider === 'simulated' && <Alert tone="warning">{t('payroll.simulatedNote')}</Alert>}
      {d?.provider === 'none' && <Alert tone="warning">{t('payroll.noProvider')}</Alert>}

      {d && (
        <Card title={t('payroll.runs')}>
          {!d.runs.length && <p>{t('payroll.noRuns')}</p>}
          {!!d.runs.length && (
            <TableRegion label={t('payroll.runs')}>
              <thead>
                <tr>
                  <th scope="col">{t('payroll.month')}</th>
                  <th scope="col">{t('payroll.scope')}</th>
                  <th scope="col">{t('payroll.status')}</th>
                  <th scope="col">{t('payroll.staff')}</th>
                  <th scope="col">{t('payroll.net')}</th>
                </tr>
              </thead>
              <tbody>
                {d.runs.map((r) => (
                  <tr key={r.id}>
                    <td>
                      <Link href={`/payroll/run?id=${r.id}`}>{r.period}</Link>
                    </td>
                    <td>{r.branchName ?? t('payroll.wholeOrg')}</td>
                    <td>{runLabel(r.status)}</td>
                    <td>{r.staffCount}</td>
                    <td>{money(r.netMinor, r.currency)}</td>
                  </tr>
                ))}
              </tbody>
            </TableRegion>
          )}
          {!!scopes.length && (
            <form onSubmit={create} style={{ marginTop: 16 }}>
              <h3 style={{ fontSize: 18 }}>{t('payroll.newRun')}</h3>
              <TextField
                label={t('payroll.month')}
                type="month"
                required
                value={form.month}
                onChange={(e) => setForm({ ...form, month: e.target.value })}
                style={{ maxWidth: 220 }}
              />
              <SelectField
                label={t('payroll.scope')}
                value={form.branchId}
                onChange={(e) => setForm({ ...form, branchId: e.target.value })}
                options={scopes}
              />
              <Button type="submit" disabled={busy || !form.month}>
                {t('payroll.create')}
              </Button>
            </form>
          )}
        </Card>
      )}

      {setup.data && (
        <Card title={t('payroll.setup')}>
          <TableRegion label={t('payroll.setup')}>
            <thead>
              <tr>
                <th scope="col">{t('hr.name')}</th>
                <th scope="col">{t('payroll.profile')}</th>
                <th scope="col">{t('payroll.structure')}</th>
              </tr>
            </thead>
            <tbody>
              {setup.data.staff.map((s) => (
                <tr key={s.staffId}>
                  <td>
                    <Link href={`/hr/staff?id=${s.staffId}`}>{s.name}</Link>
                    {s.employeeNo && ` · ${s.employeeNo}`}
                  </td>
                  <td>
                    {s.profile
                      ? `${t(`payroll.mode.${s.profile.payMode}` as 'payroll.mode.bypass')}${
                          s.profile.accountLast4 ? ` · …${s.profile.accountLast4}` : ''
                        }`
                      : t('payroll.noProfile')}
                  </td>
                  <td>
                    {s.structure
                      ? `${money(s.structure.monthlyGrossMinor, setup.data!.currency)} · ${t(
                          'payroll.from',
                          {
                            date: s.structure.effectiveFrom,
                          },
                        )}`
                      : t('payroll.noStructure')}
                  </td>
                </tr>
              ))}
            </tbody>
          </TableRegion>
        </Card>
      )}
    </PageShell>
  );
}

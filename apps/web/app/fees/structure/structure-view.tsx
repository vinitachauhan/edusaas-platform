'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell } from '@edusaas/ui';
import { amount } from '../../../lib/fees';
import { dateText, useAction, useResource } from '../../../lib/org';
import { regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';

interface Detail {
  id: string;
  name: string;
  groupName: string;
  status: string;
  appliedAt: string | null;
  invoices: number;
  fine: {
    kind: 'flat' | 'per_day';
    amountMinor: number;
    graceDays: number;
    capMinor: number | null;
  } | null;
  instalments: {
    id: string;
    name: string;
    dueOn: string;
    totalMinor: number;
    lines: { headId: string; headName: string; amountMinor: number }[];
  }[];
  canManage: boolean;
}

/** One fee structure, and invoicing its class (ADR 0010 §1). */
export function StructureView() {
  use(browser('Fees belong to the organisation open in this tab.'));
  const id = useSearchParams().get('id');
  const { tenant, info, can, error: tenantError } = useTenant();
  const allowed = !!info && can('fees.view');
  const d = useResource<Detail>(tenant, allowed && id ? `/v1/fees/structures/${id}` : null);
  const { notice, error, busy, run } = useAction();
  const [applied, setApplied] = useState<string | null>(null);
  if (!tenant) return null;
  const currency = info?.tenant.currency ?? 'INR';
  const s = d.data;

  const apply = () =>
    run(
      () =>
        regionApi<{ students: number; invoicesCreated: number }>(
          tenant,
          `/v1/fees/structures/${id}/apply`,
          {
            method: 'POST',
            body: {},
          },
        ),
      undefined,
      async (r) => {
        setApplied(t('fees.appliedResult', { students: r.students, invoices: r.invoicesCreated }));
        await d.reload();
      },
    );

  return (
    <PageShell title={s?.name ?? t('fees.structure')}>
      <p>
        <Link href="/fees">{t('fees.title')}</Link>
      </p>
      {(tenantError || d.error) && <Alert tone="error">{tenantError ?? d.error}</Alert>}
      {!id && <Alert tone="error">{t('common.notFound')}</Alert>}
      <div role="status" aria-live="polite">
        {(applied ?? notice) && <Alert tone="success">{applied ?? notice}</Alert>}
      </div>
      {error && <Alert tone="error">{error}</Alert>}
      {s && (
        <>
          <h1 style={{ fontSize: 26, marginBottom: 4 }}>{s.name}</h1>
          <p style={{ marginTop: 0 }}>
            {s.groupName} ·{' '}
            {s.appliedAt ? t('fees.appliedOn', { date: dateText(s.appliedAt) }) : t('fees.draft')} ·{' '}
            {t('fees.invoiceCount', { n: s.invoices })}
          </p>
          {s.instalments.map((i) => (
            <Card
              key={i.id}
              title={`${i.name} · ${t('fees.dueOnDate', { date: dateText(i.dueOn) })}`}
            >
              <table className="eds-table">
                <caption className="eds-sr-only">{i.name}</caption>
                <thead>
                  <tr>
                    <th scope="col">{t('fees.head')}</th>
                    <th scope="col">{t('fees.amount')}</th>
                  </tr>
                </thead>
                <tbody>
                  {i.lines.map((l) => (
                    <tr key={l.headId}>
                      <td>{l.headName}</td>
                      <td>{amount(l.amountMinor, currency)}</td>
                    </tr>
                  ))}
                  <tr>
                    <th scope="row">{t('fees.total')}</th>
                    <td>
                      <strong>{amount(i.totalMinor, currency)}</strong>
                    </td>
                  </tr>
                </tbody>
              </table>
            </Card>
          ))}
          <Card title={t('fees.fineRule')}>
            <p style={{ margin: 0 }}>
              {s.fine
                ? t(s.fine.kind === 'flat' ? 'fees.fineFlatText' : 'fees.finePerDayText', {
                    amount: amount(s.fine.amountMinor, currency),
                    grace: s.fine.graceDays,
                    cap:
                      s.fine.capMinor === null
                        ? t('fees.noCap')
                        : amount(s.fine.capMinor, currency),
                  })
                : t('fees.fineNone')}
            </p>
          </Card>
          {s.canManage && (
            <Card title={t('fees.apply')}>
              <p style={{ marginTop: 0 }}>{t('fees.applyHint')}</p>
              <Button disabled={busy} onClick={() => void apply()}>
                {t('fees.applyNow')}
              </Button>
            </Card>
          )}
        </>
      )}
    </PageShell>
  );
}

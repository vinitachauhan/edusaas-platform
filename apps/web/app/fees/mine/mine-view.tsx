'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { use } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell } from '@edusaas/ui';
import { FeeTables } from '../../../components/fee-tables';
import { amount, type Payment, type StudentFees } from '../../../lib/fees';
import { downloadFile, useAction, useResource } from '../../../lib/org';
import { regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';

/** A parent's children, or a student's own fees, with online payment (ADR 0010 §6). */
export function MyFeesView() {
  use(browser('Fees belong to the organisation open in this tab.'));
  const checkoutId = useSearchParams().get('checkout');
  const { tenant, info, can, error: tenantError } = useTenant();
  const allowed = !!info && can('fees.view');
  const data = useResource<{ students: StudentFees[]; online: boolean }>(
    tenant,
    allowed ? '/v1/fees/mine' : null,
  );
  const back = useResource<{ status: string; payment: { receiptNo: string } | null }>(
    tenant,
    allowed && checkoutId ? `/v1/fees/checkouts/${checkoutId}` : null,
  );
  const { error, busy, run } = useAction();
  if (!tenant) return null;

  const payOnline = (s: StudentFees) =>
    run(async () => {
      const c = await regionApi<{ url: string }>(tenant, '/v1/fees/checkouts', {
        method: 'POST',
        body: { studentId: s.student.id },
      });
      window.location.assign(c.url);
    });
  const download = (p: Payment) =>
    run(() =>
      downloadFile(
        tenant,
        `/v1/fees/payments/${p.id}/receipt`,
        `${p.receiptNo.replace(/\//g, '-')}.pdf`,
      ),
    );

  return (
    <PageShell title={t('fees.mine')}>
      <p>
        <Link href="/home">{t('app.name')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('fees.mine')}</h1>
      {(tenantError || data.error) && <Alert tone="error">{tenantError ?? data.error}</Alert>}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div role="status" aria-live="polite">
        {back.data?.status === 'paid' && (
          <Alert tone="success">
            {t('fees.paidOnline', { receipt: back.data.payment?.receiptNo ?? '' })}
          </Alert>
        )}
        {back.data && back.data.status === 'created' && (
          <Alert tone="info">{t('fees.paymentPending')}</Alert>
        )}
        {back.data?.status === 'failed' && <Alert tone="warning">{t('fees.paymentFailed')}</Alert>}
      </div>
      {error && <Alert tone="error">{error}</Alert>}
      {data.data && !data.data.students.length && <p>{t('fees.noneMine')}</p>}
      {data.data?.students.map((s) => (
        <section key={s.student.id} aria-labelledby={`fees-${s.student.id}`}>
          <h2 id={`fees-${s.student.id}`} style={{ fontSize: 20 }}>
            {s.student.name} · {s.student.groupName}
          </h2>
          {s.totals.outstandingMinor > 0 && (
            <Card title={t('fees.payNow')}>
              <p style={{ marginTop: 0 }}>
                {t('fees.dueNow', { amount: amount(s.totals.outstandingMinor, s.currency) })}
              </p>
              {s.can.pay && data.data!.online ? (
                <Button disabled={busy} onClick={() => void payOnline(s)}>
                  {t('fees.payOnline')}
                  <span className="eds-sr-only"> {s.student.name}</span>
                </Button>
              ) : (
                <p>{t('fees.payAtCounter')}</p>
              )}
            </Card>
          )}
          <FeeTables fees={s} onReceipt={download} busy={busy} />
        </section>
      ))}
    </PageShell>
  );
}

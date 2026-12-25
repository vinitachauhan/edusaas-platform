'use client';

import type { ReactNode } from 'react';
import { t } from '@edusaas/i18n';
import { Button, Card } from '@edusaas/ui';
import { type Payslip, type PayslipLine } from '../../lib/hr';
import { money } from '../../lib/money';

/** A table that scrolls sideways on its own at narrow widths (keyboard reachable). */
export function TableRegion({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div role="region" aria-label={label} tabIndex={0} style={{ overflowX: 'auto' }}>
      <table className="eds-table">
        <caption className="eds-sr-only">{label}</caption>
        {children}
      </table>
    </div>
  );
}

/** One payslip, drawn from its stored lines. */
export function PayslipCard({
  slip,
  onClose,
  onPdf,
}: {
  slip: Payslip;
  onClose: () => void;
  onPdf: () => void;
}) {
  const m = (v: number) => money(v, slip.currency);
  const list = (lines: PayslipLine[], label: string) =>
    lines.length > 0 && (
      <>
        <h3 style={{ fontSize: 17, marginBottom: 4 }}>{label}</h3>
        <dl
          style={{
            display: 'grid',
            gridTemplateColumns: 'minmax(0, 1fr) auto',
            gap: '4px 16px',
            margin: 0,
          }}
        >
          {lines.map((l) => (
            <div key={l.code} style={{ display: 'contents' }}>
              <dt>{l.name}</dt>
              <dd style={{ margin: 0, textAlign: 'right' }}>{m(l.amountMinor)}</dd>
            </div>
          ))}
        </dl>
      </>
    );
  return (
    <Card title={t('payroll.payslipFor', { period: slip.period })}>
      <p>
        {slip.staff.name}
        {slip.staff.employeeNo ? ` · ${slip.staff.employeeNo}` : ''}
        <br />
        {t('payroll.payableDays', { payable: slip.days.payable, days: slip.days.inPeriod })}
        {slip.days.lop > 0 && ` · ${t('payroll.lop')}: ${slip.days.lop}`}
      </p>
      {list(
        slip.lines.filter((l) => l.kind === 'earning'),
        t('payroll.earnings'),
      )}
      {list(
        slip.lines.filter((l) => l.kind === 'statutory' || l.kind === 'deduction'),
        t('payroll.deductions'),
      )}
      {list(
        slip.lines.filter((l) => l.kind === 'employer'),
        t('payroll.employerLines'),
      )}
      <p style={{ fontSize: 18, fontWeight: 700 }}>
        {t('payroll.net')}: {m(slip.netMinor)}
      </p>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        {slip.status === 'final' && (
          <Button variant="secondary" onClick={onPdf}>
            {t('payroll.pdf')}
          </Button>
        )}
        <Button variant="secondary" onClick={onClose}>
          {t('payroll.close')}
        </Button>
      </div>
    </Card>
  );
}

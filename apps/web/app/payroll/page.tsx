import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { PayrollView } from './payroll-view';

export const metadata: Metadata = { title: t('payroll.title') };

export default function PayrollPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <PayrollView />
    </Suspense>
  );
}

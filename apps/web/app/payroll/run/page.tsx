import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { RunView } from './run-view';

export const metadata: Metadata = { title: t('payroll.title') };

export default function PayrollRunPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <RunView />
    </Suspense>
  );
}

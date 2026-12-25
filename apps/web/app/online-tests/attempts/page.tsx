import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { AttemptsView } from './attempts-view';

export const metadata: Metadata = { title: t('tests.attempts') };

export default function TestAttemptsPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <AttemptsView />
    </Suspense>
  );
}

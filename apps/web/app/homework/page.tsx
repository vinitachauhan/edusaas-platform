import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { HomeworkView } from './homework-view';

export const metadata: Metadata = { title: t('hw.title') };

export default function HomeworkPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <HomeworkView />
    </Suspense>
  );
}

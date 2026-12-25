import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { HomeworkItemView } from './item-view';

export const metadata: Metadata = { title: t('hw.one') };

export default function HomeworkItemPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <HomeworkItemView />
    </Suspense>
  );
}

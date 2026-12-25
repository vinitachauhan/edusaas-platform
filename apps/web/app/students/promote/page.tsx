import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { PromoteView } from './promote-view';

export const metadata: Metadata = { title: t('promote.title') };

export default function PromotePage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <PromoteView />
    </Suspense>
  );
}

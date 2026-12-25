import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { NoticeView } from './notice-view';

export const metadata: Metadata = { title: t('notices.one') };

export default function NoticePage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <NoticeView />
    </Suspense>
  );
}

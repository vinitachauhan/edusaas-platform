import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { ModerationView } from './moderation-view';

export const metadata: Metadata = { title: t('chat.moderation') };

export default function ModerationPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <ModerationView />
    </Suspense>
  );
}

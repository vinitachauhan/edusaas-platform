import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { HelpView } from './help-view';

export const metadata: Metadata = { title: t('help.title') };

export default function HelpPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <HelpView />
    </Suspense>
  );
}

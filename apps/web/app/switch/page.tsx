import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { PageShell } from '@edusaas/ui';
import { Switcher } from './switcher';

export const metadata: Metadata = { title: t('switcher.title') };

export default function SwitchPage() {
  return (
    <PageShell title={t('app.name')}>
      <h1 style={{ fontSize: 26 }}>{t('switcher.title')}</h1>
      <Suspense fallback={<p>{t('common.loading')}</p>}>
        <Switcher />
      </Suspense>
    </PageShell>
  );
}

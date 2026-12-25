import { type ReactNode, Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { PageShell } from '@edusaas/ui';

export function AuthFrame({ heading, children }: { heading: string; children: ReactNode }) {
  return (
    <PageShell
      title={`${t('app.name')} · ${t('admin.title')}`}
      banner={
        <div role="note" style={{ background: '#7a2e0e', color: '#fff', padding: '8px 24px' }}>
          {t('admin.restricted')}
        </div>
      }
    >
      <div style={{ maxWidth: 440, margin: '0 auto' }}>
        <h1 style={{ fontSize: 26 }}>{heading}</h1>
        <Suspense fallback={<p>{t('common.loading')}</p>}>{children}</Suspense>
      </div>
    </PageShell>
  );
}

import type { ReactNode } from 'react';
import { t } from '@edusaas/i18n';
import { PageShell } from '@edusaas/ui';

/** Narrow, centred column for the sign-in screens. */
export function AuthFrame({ children }: { children: ReactNode }) {
  return (
    <PageShell title={t('app.name')}>
      <div style={{ maxWidth: 440, margin: '0 auto' }}>{children}</div>
    </PageShell>
  );
}

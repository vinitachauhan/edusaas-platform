import { type ReactNode, Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { AdminShell } from './admin-shell';

/** Server wrapper: the shell is browser-only, so it sits behind a Suspense boundary. */
export function AdminPage({
  title,
  needs,
  children,
}: {
  title: string;
  needs?: string[];
  children: ReactNode;
}) {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <AdminShell title={title} needs={needs}>
        {children}
      </AdminShell>
    </Suspense>
  );
}

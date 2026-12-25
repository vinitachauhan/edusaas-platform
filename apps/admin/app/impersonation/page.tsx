import type { Metadata } from 'next';
import { t } from '@edusaas/i18n';
import { AdminPage } from '../../components/page';
import { Impersonation } from './impersonation';

export const metadata: Metadata = { title: t('admin.imp.title') };

export default function ImpersonationPage() {
  return (
    <AdminPage
      title={t('admin.imp.title')}
      needs={['platform.impersonation.request', 'platform.impersonation.approve']}
    >
      <Impersonation />
    </AdminPage>
  );
}

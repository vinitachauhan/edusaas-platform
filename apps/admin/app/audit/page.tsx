import type { Metadata } from 'next';
import { t } from '@edusaas/i18n';
import { AdminPage } from '../../components/page';
import { AuditView } from './audit-view';

export const metadata: Metadata = { title: t('admin.audit.title') };

export default function AuditPage() {
  return (
    <AdminPage title={t('admin.audit.title')} needs={['platform.audit.view']}>
      <AuditView />
    </AdminPage>
  );
}

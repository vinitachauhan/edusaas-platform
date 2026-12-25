import type { Metadata } from 'next';
import { t } from '@edusaas/i18n';
import { AdminPage } from '../../components/page';
import { StatusView } from './status-view';

export const metadata: Metadata = { title: t('admin.status.pageTitle') };

export default function StatusAdminPage() {
  return (
    <AdminPage title={t('admin.status.pageTitle')} needs={['platform.status.manage']}>
      <StatusView />
    </AdminPage>
  );
}

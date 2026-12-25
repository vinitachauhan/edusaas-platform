import type { Metadata } from 'next';
import { t } from '@edusaas/i18n';
import { AdminPage } from '../../components/page';
import { TenantsList } from './tenants-list';

export const metadata: Metadata = { title: t('admin.tenants.title') };

export default function TenantsPage() {
  return (
    <AdminPage title={t('admin.tenants.title')} needs={['platform.tenants.view']}>
      <TenantsList />
    </AdminPage>
  );
}

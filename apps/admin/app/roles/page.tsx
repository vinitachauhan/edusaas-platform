import type { Metadata } from 'next';
import { t } from '@edusaas/i18n';
import { AdminPage } from '../../components/page';
import { RolesView } from './roles-view';

export const metadata: Metadata = { title: t('admin.roles.title') };

export default function RolesPage() {
  return (
    <AdminPage
      title={t('admin.roles.title')}
      needs={['platform.staff.view', 'platform.staff.manage', 'platform.roles.manage']}
    >
      <RolesView />
    </AdminPage>
  );
}

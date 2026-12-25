import type { Metadata } from 'next';
import { t } from '@edusaas/i18n';
import { AdminPage } from '../../components/page';
import { AccountView } from './account-view';

export const metadata: Metadata = { title: t('admin.account.title') };

export default function AccountPage() {
  return (
    <AdminPage title={t('admin.account.title')} needs={[]}>
      <AccountView />
    </AdminPage>
  );
}

import type { Metadata } from 'next';
import { t } from '@edusaas/i18n';
import { AdminPage } from '../../../components/page';
import { SettingsView } from './settings-view';

export const metadata: Metadata = { title: t('admin.support.settings') };

export default function SupportSettingsPage() {
  return (
    <AdminPage
      title={t('admin.support.settings')}
      needs={['platform.sla.view', 'platform.sla.manage', 'platform.tickets.assign']}
    >
      <SettingsView />
    </AdminPage>
  );
}

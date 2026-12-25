import type { Metadata } from 'next';
import { t } from '@edusaas/i18n';
import { AdminPage } from '../../components/page';
import { FlagsView } from './flags-view';

export const metadata: Metadata = { title: t('admin.flags.title') };

export default function FlagsPage() {
  return (
    <AdminPage
      title={t('admin.flags.title')}
      needs={['platform.flags.view', 'platform.flags.manage']}
    >
      <FlagsView />
    </AdminPage>
  );
}

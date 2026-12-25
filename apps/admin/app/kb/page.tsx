import type { Metadata } from 'next';
import { t } from '@edusaas/i18n';
import { AdminPage } from '../../components/page';
import { KbView } from './kb-view';

export const metadata: Metadata = { title: t('admin.kb.pageTitle') };

export default function KbPage() {
  return (
    <AdminPage title={t('admin.kb.pageTitle')} needs={['platform.kb.manage']}>
      <KbView />
    </AdminPage>
  );
}

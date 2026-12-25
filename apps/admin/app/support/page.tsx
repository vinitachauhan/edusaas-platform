import type { Metadata } from 'next';
import { t } from '@edusaas/i18n';
import { AdminPage } from '../../components/page';
import { DeskView } from './desk-view';

export const metadata: Metadata = { title: t('admin.support.title') };

export default function SupportPage() {
  return (
    <AdminPage title={t('admin.support.title')} needs={['platform.tickets.work']}>
      <DeskView />
    </AdminPage>
  );
}

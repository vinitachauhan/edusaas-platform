import type { Metadata } from 'next';
import { t } from '@edusaas/i18n';
import { AdminPage } from '../../components/page';
import { AnnouncementsView } from './announcements-view';

export const metadata: Metadata = { title: t('admin.ann.pageTitle') };

export default function AnnouncementsPage() {
  return (
    <AdminPage title={t('admin.ann.pageTitle')} needs={['platform.announcements.manage']}>
      <AnnouncementsView />
    </AdminPage>
  );
}

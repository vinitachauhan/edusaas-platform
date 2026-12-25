import type { Metadata } from 'next';
import { t } from '@edusaas/i18n';
import { StatusView } from './status-view';

export const metadata: Metadata = { title: t('status.title') };

export default function StatusPage() {
  return <StatusView />;
}

import type { Metadata } from 'next';
import { t } from '@edusaas/i18n';
import { AuthFrame } from '../../components/auth-frame';
import { Enroll } from './enroll';

export const metadata: Metadata = { title: t('admin.enroll.title') };

export default function EnrollPage() {
  return (
    <AuthFrame heading={t('admin.enroll.title')}>
      <Enroll />
    </AuthFrame>
  );
}

import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { AuthFrame } from '../../components/auth-frame';
import { SignupFlow } from './signup-flow';

export const metadata: Metadata = { title: t('signup.title') };

export default function SignupPage() {
  return (
    <AuthFrame>
      <h1 style={{ fontSize: 26 }}>{t('signup.title')}</h1>
      <Suspense fallback={<p>{t('common.loading')}</p>}>
        <SignupFlow />
      </Suspense>
    </AuthFrame>
  );
}

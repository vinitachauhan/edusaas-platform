'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { use, useEffect, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert } from '@edusaas/ui';
import { ApiError } from '@edusaas/web-client';
import { FactorSetup, RecoveryCodes } from '../../components/factor-setup';
import { cp } from '../../lib/api';
import { describeError } from '../../lib/errors';
import type { StaffMe } from '../../lib/staff';

/** Mandatory MFA: a staff session without a second factor can only reach this page. */
export function Enroll() {
  use(browser('Enrolment uses the staff session cookie and the passkey prompt.'));
  const router = useRouter();
  const [me, setMe] = useState<StaffMe | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    cp<StaffMe>('/v1/auth/me')
      .then((m) => {
        if (m.mfa.satisfiedThisSession) router.replace('/tenants');
        else setMe(m);
      })
      .catch((e: unknown) => {
        if (e instanceof ApiError && e.status === 401) router.replace('/sign-in');
        else setError(describeError(e));
      });
  }, [router]);

  if (error) return <Alert tone="error">{error}</Alert>;
  if (codes) {
    return (
      <>
        <Alert tone="success">{t('admin.enroll.done')}</Alert>
        <RecoveryCodes codes={codes} />
        <Link href="/tenants" style={{ fontWeight: 600 }}>
          {t('common.continue')}
        </Link>
      </>
    );
  }
  if (!me) return <p>{t('common.loading')}</p>;
  return (
    <>
      <p>{t('admin.enroll.intro')}</p>
      <FactorSetup
        hasTotp={false}
        onDone={() =>
          void cp<{ codes: string[] }>('/v1/auth/mfa/recovery-codes', { method: 'POST' })
            .then((r) => setCodes(r.codes))
            .catch((e: unknown) => setError(describeError(e)))
        }
      />
    </>
  );
}

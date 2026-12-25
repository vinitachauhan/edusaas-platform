'use client';

import Link from 'next/link';
import { useState } from 'react';
import { t } from '@edusaas/i18n';
import { Alert } from '@edusaas/ui';

const DAY = 86_400_000;

/**
 * The subscription's state on every page (Flow 2): days left in the trial, a failed
 * payment, read-only or suspended access, or a prompt to upgrade. Owners get a link
 * to the billing page; everyone else is told who can fix it.
 */
export function SubscriptionBanner({
  state,
  trialEndsAt,
  upgradeRequired,
  canManage,
}: {
  state: string;
  trialEndsAt: string | null;
  upgradeRequired: boolean;
  canManage: boolean;
}) {
  // Read once per mount: the day count does not need to tick while the page is open.
  const [now] = useState(() => Date.now());
  const action = canManage ? (
    <>
      {' '}
      <Link href="/billing">{t('banner.billingLink')}</Link>
    </>
  ) : (
    <> {t('banner.askOwner')}</>
  );
  if (state === 'trialing' && trialEndsAt) {
    const days = Math.max(0, Math.ceil((new Date(trialEndsAt).getTime() - now) / DAY));
    return (
      <Alert tone={days <= 3 ? 'warning' : 'info'}>
        {t('banner.trial', { days })}
        {canManage && action}
      </Alert>
    );
  }
  if (state === 'past_due')
    return (
      <Alert tone="warning">
        {t('banner.pastDue')}
        {action}
      </Alert>
    );
  if (state === 'read_only')
    return (
      <Alert tone="error">
        {t('banner.readOnly')}
        {action}
      </Alert>
    );
  if (state === 'suspended')
    return (
      <Alert tone="error">
        {t('home.suspended')}
        {canManage && action}
      </Alert>
    );
  if (state === 'cancelled')
    return (
      <Alert tone="warning">
        {t('banner.cancelled')}
        {canManage && action}
      </Alert>
    );
  if (upgradeRequired)
    return (
      <Alert tone="warning">
        {t('banner.upgrade')}
        {action}
      </Alert>
    );
  return null;
}

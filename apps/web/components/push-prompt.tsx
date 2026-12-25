'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { t } from '@edusaas/i18n';
import { Button } from '@edusaas/ui';
import {
  currentSubscription,
  dismissPushPrompt,
  pushPromptDismissed,
  pushSupported,
  subscribePush,
} from '../lib/push';
import type { CurrentTenant } from '../lib/tenant';

/** A one-time offer on the home page to turn on notifications for this device. */
export function PushPrompt({ tenant }: { tenant: CurrentTenant }) {
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!pushSupported() || pushPromptDismissed() || Notification.permission === 'denied') return;
    void currentSubscription().then((s) => setShow(!s));
  }, []);
  if (!show) return null;
  const close = () => {
    dismissPushPrompt();
    setShow(false);
  };
  return (
    <aside
      aria-label={t('push.offer')}
      style={{
        border: '1px solid var(--eds-color-border)',
        borderRadius: 8,
        padding: 12,
        margin: '12px 0',
      }}
    >
      <p style={{ marginTop: 0 }}>{t('push.offerText')}</p>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        <Button
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void subscribePush(tenant)
              .catch(() => false)
              .finally(() => {
                setBusy(false);
                close();
              });
          }}
        >
          {t('push.turnOn')}
        </Button>
        <Button variant="secondary" onClick={close}>
          {t('push.notNow')}
        </Button>
        <Link href="/settings/device">{t('push.settings')}</Link>
      </div>
    </aside>
  );
}

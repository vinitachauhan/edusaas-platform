'use client';

import Link from 'next/link';
import { use, useEffect, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell } from '@edusaas/ui';
import { lowBandwidth, setLowBandwidth } from '../../../lib/comms';
import { useAction } from '../../../lib/org';
import {
  canInstall,
  currentSubscription,
  install,
  onInstallChange,
  pushSupported,
  subscribePush,
  unsubscribePush,
} from '../../../lib/push';
import { regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';

/** This device: notifications, installing the app, and low-bandwidth mode (ADR 0011 §6). */
export function DeviceView() {
  use(browser('Device settings are kept in this browser.'));
  const { tenant, error: tenantError } = useTenant();
  const [low, setLow] = useState(lowBandwidth);
  const [subscribed, setSubscribed] = useState<boolean | null>(null);
  const [installable, setInstallable] = useState(canInstall);
  const { notice, error, busy, run } = useAction();
  const supported = pushSupported();

  useEffect(() => {
    void currentSubscription().then((s) => setSubscribed(!!s));
    return onInstallChange(() => setInstallable(canInstall()));
  }, []);
  if (!tenant) return null;
  const denied = supported && Notification.permission === 'denied';

  return (
    <PageShell title={t('device.title')}>
      <p>
        <Link href="/home">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('device.title')}</h1>
      {tenantError && <Alert tone="error">{tenantError}</Alert>}
      <div aria-live="polite">{notice && <Alert tone="success">{notice}</Alert>}</div>
      {error && <Alert tone="error">{error}</Alert>}

      <Card title={t('push.title')}>
        {!supported ? (
          <p>{t('push.unsupported')}</p>
        ) : denied ? (
          <p>{t('push.denied')}</p>
        ) : (
          <>
            <p>{subscribed ? t('push.on') : t('push.off')}</p>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {subscribed ? (
                <>
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onClick={() =>
                      void run(
                        () =>
                          regionApi<{ devices: number; sent: number }>(tenant, '/v1/push/test', {
                            method: 'POST',
                          }),
                        t('push.testSent'),
                      )
                    }
                  >
                    {t('push.test')}
                  </Button>
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onClick={() =>
                      void run(
                        () => unsubscribePush(tenant),
                        t('push.turnedOff'),
                        () => setSubscribed(false),
                      )
                    }
                  >
                    {t('push.turnOff')}
                  </Button>
                </>
              ) : (
                <Button
                  disabled={busy}
                  onClick={() =>
                    void run(
                      () => subscribePush(tenant),
                      undefined,
                      (ok) => setSubscribed(ok),
                    )
                  }
                >
                  {t('push.turnOn')}
                </Button>
              )}
            </div>
          </>
        )}
      </Card>

      <Card title={t('device.install')}>
        {installable ? (
          <Button onClick={() => void install()}>{t('device.installIt')}</Button>
        ) : (
          <p>{t('device.installHow')}</p>
        )}
      </Card>

      <Card title={t('device.low')}>
        <p>{t('device.lowText')}</p>
        <label style={{ display: 'flex', gap: 6, minHeight: 44, alignItems: 'center' }}>
          <input
            type="checkbox"
            checked={low}
            onChange={(e) => {
              setLowBandwidth(e.target.checked);
              setLow(e.target.checked);
            }}
          />
          {t('device.lowOn')}
        </label>
      </Card>
    </PageShell>
  );
}

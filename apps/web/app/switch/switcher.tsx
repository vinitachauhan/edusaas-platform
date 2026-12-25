'use client';

import { useRouter } from 'next/navigation';
import { use, useEffect, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card } from '@edusaas/ui';
import { apiRequest, ApiError } from '@edusaas/web-client';
import { assertionFor, edgeLogout, listTenants, type TenantChoice } from '../../lib/edge';
import { describeError } from '../../lib/errors';
import { setCurrentTenant } from '../../lib/tenant';

/** The tenant switcher (ADR 0003): every organisation in every region, from the auth edge. */
export function Switcher() {
  use(browser('The switcher keeps the chosen organisation in this tab.'));
  const router = useRouter();
  const [data, setData] = useState<{
    tenants: TenantChoice[];
    unavailableRegions: string[];
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState<string | null>(null);

  useEffect(() => {
    listTenants()
      .then(setData)
      .catch((e: unknown) => {
        if (e instanceof ApiError && e.status === 401) router.replace('/sign-in?returnTo=/switch');
        else setError(describeError(e));
      });
  }, [router]);

  const open = async (tc: TenantChoice) => {
    setOpening(tc.tenantId);
    setError(null);
    try {
      // A one-use assertion from the edge, exchanged for this region's session cookie.
      const a = await assertionFor(tc.region);
      await apiRequest(a.apiUrl, '/v1/auth/session', { body: { assertion: a.assertion } });
      setCurrentTenant({
        tenantId: tc.tenantId,
        name: tc.name,
        region: tc.region,
        apiUrl: a.apiUrl,
      });
      router.push('/home');
    } catch (e) {
      setError(describeError(e));
      setOpening(null);
    }
  };

  if (error && !data) return <Alert tone="error">{error}</Alert>;
  if (!data) return <p>{t('common.loading')}</p>;
  return (
    <div>
      <p>{t('switcher.intro')}</p>
      {error && <Alert tone="error">{error}</Alert>}
      {data.unavailableRegions.length > 0 && (
        <Alert tone="warning">{t('switcher.unavailable')}</Alert>
      )}
      {data.tenants.length === 0 && <Alert>{t('switcher.empty')}</Alert>}
      <ul style={{ listStyle: 'none', padding: 0 }}>
        {data.tenants.map((tc) => (
          <li key={tc.tenantId}>
            <Card title={tc.name} headingLevel={2}>
              <p style={{ margin: '0 0 8px' }}>
                {t('switcher.roles', { roles: tc.roles.join(', ') || '—' })}
              </p>
              <p style={{ margin: '0 0 12px', color: 'var(--eds-color-text-muted)' }}>
                {t('switcher.region', { region: tc.region })}
              </p>
              <Button disabled={opening !== null} onClick={() => void open(tc)}>
                {opening === tc.tenantId
                  ? t('common.loading')
                  : t('switcher.open', { name: tc.name })}
              </Button>
            </Card>
          </li>
        ))}
      </ul>
      <Button
        variant="secondary"
        onClick={() =>
          void edgeLogout()
            .catch(() => undefined)
            .then(() => {
              setCurrentTenant(null);
              router.push('/sign-in');
            })
        }
      >
        {t('common.signOut')}
      </Button>
    </div>
  );
}

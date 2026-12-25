'use client';

import { useRouter } from 'next/navigation';
import { use, useEffect, useRef, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert } from '@edusaas/ui';
import { apiRequest, takeHashParams } from '@edusaas/web-client';
import { describeError } from '../../lib/errors';
import { setCurrentTenant } from '../../lib/tenant';

/**
 * Opened from the Admin console with a one-use assertion in the #fragment.
 * Exchanges it at the region for a session limited to one organisation (ADR 0004).
 */
export function StartImpersonation() {
  use(browser('The assertion arrives in the URL fragment.'));
  const router = useRouter();
  const [link] = useState(() => {
    const p = takeHashParams();
    const region = p.get('region');
    const assertion = p.get('assertion');
    const api = p.get('api');
    return assertion && api && (region === 'in' || region === 'us')
      ? { assertion, api, region: region as 'in' | 'us' }
      : null;
  });
  const [error, setError] = useState<string | null>(() =>
    link ? null : t('imp.failed', { message: t('common.error.generic') }),
  );
  const started = useRef(false);

  useEffect(() => {
    if (started.current || !link) return;
    started.current = true;
    const { assertion, api, region } = link;
    apiRequest<{ tenantId: string; user: { displayName: string } }>(api, '/v1/auth/impersonation', {
      body: { assertion },
    })
      .then((r) => {
        setCurrentTenant({
          tenantId: r.tenantId,
          name: r.user.displayName,
          region,
          apiUrl: api,
          impersonation: true,
        });
        router.replace('/home');
      })
      .catch((e: unknown) => setError(t('imp.failed', { message: describeError(e) })));
  }, [link, router]);

  return error ? <Alert tone="error">{error}</Alert> : <p role="status">{t('imp.starting')}</p>;
}

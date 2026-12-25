'use client';

import { useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { t } from '@edusaas/i18n';
import { Alert, PageShell } from '@edusaas/ui';
import { describeError } from '../../../lib/errors';
import { publicApi } from '../../../lib/use-tenant';
import { Rate } from '../request/request-view';

/** Rating from the link in the "resolved" email: no sign-in, the token is the permission. */
export function RateView() {
  const params = useSearchParams();
  const ticketId = params.get('ticket') ?? '';
  const token = params.get('token') ?? '';
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const valid = /^[0-9a-f-]{36}$/i.test(ticketId) && token.length >= 20;

  return (
    <PageShell title={t('help.rate')}>
      <h1 style={{ fontSize: 24 }}>{t('help.rate')}</h1>
      {error && <Alert tone="error">{error}</Alert>}
      {!valid && <Alert tone="error">{t('help.rate.badLink')}</Alert>}
      {valid && done && <Alert tone="success">{t('help.thanks')}</Alert>}
      {valid && !done && (
        <Rate
          onRate={(score, comment) =>
            publicApi('/v1/public/csat', { ticketId, token, score, comment })
              .then(() => setDone(true))
              .catch((e: unknown) => setError(describeError(e)))
          }
        />
      )}
    </PageShell>
  );
}

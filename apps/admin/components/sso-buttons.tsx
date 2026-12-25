'use client';

import { useEffect, useState } from 'react';
import { t } from '@edusaas/i18n';
import { Button } from '@edusaas/ui';
import { cp } from '../lib/api';
import { startSso } from '../lib/auth';

export function SsoButtons({
  inviteToken,
  onError,
}: {
  inviteToken?: string;
  onError: (e: unknown) => void;
}) {
  const [providers, setProviders] = useState<string[]>([]);
  useEffect(() => {
    cp<{ providers: string[] }>('/v1/auth/providers')
      .then((r) => setProviders(r.providers))
      .catch(() => setProviders([]));
  }, []);
  if (!providers.length) return null;
  return (
    <div style={{ marginTop: 24, display: 'grid', gap: 12 }}>
      <p style={{ textAlign: 'center', color: 'var(--eds-color-text-muted)', margin: 0 }}>
        {t('common.or')}
      </p>
      {providers.map((p) => (
        <Button
          key={p}
          variant="secondary"
          onClick={() => void startSso(p, inviteToken).catch(onError)}
        >
          {t(p === 'google' ? 'auth.sso.google' : 'auth.sso.microsoft')}
        </Button>
      ))}
    </div>
  );
}

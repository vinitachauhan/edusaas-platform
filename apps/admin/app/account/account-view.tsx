'use client';

import { useState } from 'react';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card } from '@edusaas/ui';
import { FactorSetup, RecoveryCodes } from '../../components/factor-setup';
import { cp } from '../../lib/api';
import { describeError } from '../../lib/errors';
import { useStaff, when } from '../../lib/staff';

/** The staff member's own second factors. */
export function AccountView() {
  const { me, reload } = useStaff();
  const [notice, setNotice] = useState<{ tone: 'success' | 'error'; text: string } | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);

  const run = (p: Promise<unknown>, ok?: string) =>
    p
      .then(() => {
        if (ok) setNotice({ tone: 'success', text: ok });
        return reload();
      })
      .catch((e: unknown) => setNotice({ tone: 'error', text: describeError(e) }));

  const newCodes = () =>
    cp<{ codes: string[] }>('/v1/auth/mfa/recovery-codes', { method: 'POST' })
      .then((r) => {
        setCodes(r.codes);
        return reload();
      })
      .catch((e: unknown) => setNotice({ tone: 'error', text: describeError(e) }));

  const realFactors = me.mfa.methods.filter((m) => m !== 'recovery');
  return (
    <>
      {notice && <Alert tone={notice.tone}>{notice.text}</Alert>}
      <Card title={me.displayName}>
        <p>{me.email}</p>
        <p>{me.roles.map((r) => r.name).join(', ')}</p>
      </Card>
      <Card title={t('security.passkeys.title')}>
        {me.mfa.passkeys.length === 0 ? (
          <p>{t('security.passkeys.none')}</p>
        ) : (
          <ul style={{ listStyle: 'none', padding: 0 }}>
            {me.mfa.passkeys.map((p) => (
              <li key={p.id} style={{ marginBottom: 8 }}>
                <strong>{p.name}</strong> ·{' '}
                {p.lastUsedAt
                  ? t('security.passkeys.lastUsed', { date: when(p.lastUsedAt) })
                  : t('security.passkeys.created', { date: when(p.createdAt) })}{' '}
                <Button
                  variant="secondary"
                  aria-label={`${t('common.remove')} ${p.name}`}
                  onClick={() =>
                    void run(
                      cp(`/v1/auth/mfa/passkeys/${p.id}`, { method: 'DELETE' }),
                      t('security.passkeys.removed'),
                    )
                  }
                >
                  {t('common.remove')}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </Card>
      {me.mfa.methods.includes('totp') && (
        <Card title={t('security.totp.title')}>
          <p>{t('security.totp.on')}</p>
          {realFactors.length > 1 && (
            <Button
              variant="secondary"
              onClick={() => void run(cp('/v1/auth/mfa/totp', { method: 'DELETE' }))}
            >
              {t('common.remove')}
            </Button>
          )}
        </Card>
      )}
      <FactorSetup
        hasTotp={me.mfa.methods.includes('totp')}
        onDone={(text) => void run(Promise.resolve(), text)}
      />
      {codes ? (
        <RecoveryCodes codes={codes} />
      ) : (
        <Card title={t('security.recovery.title')}>
          <p>{t('security.recovery.left', { count: me.mfa.recoveryCodesLeft })}</p>
          <Button onClick={() => void newCodes()}>{t('security.recovery.generate')}</Button>
        </Card>
      )}
    </>
  );
}

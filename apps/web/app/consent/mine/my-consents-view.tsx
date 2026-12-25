'use client';

import Link from 'next/link';
import { use } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell } from '@edusaas/ui';
import { useAction, useResource } from '../../../lib/org';
import { regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';
import { consentStatus, type PurposeState } from '../../students/view/student-consents';

interface Mine {
  students: { id: string; fullName: string; purposes: PurposeState[] }[];
}

/**
 * For parents (their children) and students (themselves): what the organisation
 * asks, and a way to give, refuse or withdraw consent at any time (Q10).
 */
export function MyConsentsView() {
  use(browser('Consents belong to the organisation open in this tab.'));
  const { tenant, info, can, error: tenantError } = useTenant();
  const allowed = !!info && can('consent.give');
  const data = useResource<Mine>(tenant, allowed ? '/v1/consent/mine' : null);
  const { notice, error, busy, run } = useAction();

  if (!tenant) return null;
  const answer = (studentId: string, p: PurposeState, status: 'given' | 'refused' | 'withdrawn') =>
    run(
      () =>
        regionApi(tenant, '/v1/consent/mine', {
          method: 'POST',
          body: { studentId, purposeId: p.id, status },
        }),
      t('consent.saved', { purpose: p.title }),
      data.reload,
    );

  return (
    <PageShell title={t('consent.mine')}>
      <p>
        <Link href="/home">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('consent.mine')}</h1>
      <p>{t('consent.mineIntro')}</p>
      {(tenantError || data.error) && <Alert tone="error">{tenantError ?? data.error}</Alert>}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div role="status" aria-live="polite">
        {notice && <Alert tone="success">{notice}</Alert>}
      </div>
      {error && <Alert tone="error">{error}</Alert>}
      {data.data && !data.data.students.length && <p>{t('consent.noStudents')}</p>}
      {data.data?.students.map((s) => (
        <Card key={s.id} title={s.fullName}>
          {s.purposes.map((p) => (
            <section
              key={p.id}
              aria-labelledby={`p-${s.id}-${p.id}`}
              style={{ borderTop: '1px solid var(--eds-color-border)', padding: '12px 0' }}
            >
              <h3 id={`p-${s.id}-${p.id}`} style={{ margin: '0 0 4px' }}>
                {p.title}
                {p.required && ` (${t('consent.required')})`}
              </h3>
              <p style={{ whiteSpace: 'pre-wrap', margin: '0 0 8px' }}>{p.description}</p>
              <p style={{ margin: '0 0 8px' }}>
                {t('consent.current')} <strong>{consentStatus(p)}</strong>
                {p.givenBy && p.at && ` · ${p.givenBy}, ${new Date(p.at).toLocaleDateString()}`}
              </p>
              {p.outdated && <Alert tone="warning">{t('consent.outdatedHelp')}</Alert>}
              <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                {(p.status !== 'given' || p.outdated) && (
                  <Button onClick={() => void answer(s.id, p, 'given')} disabled={busy}>
                    {t('consent.give')}
                    <span className="eds-sr-only">
                      {' '}
                      {t('consent.forWhom', { purpose: p.title, name: s.fullName })}
                    </span>
                  </Button>
                )}
                {p.status === 'pending' && (
                  <Button
                    variant="secondary"
                    onClick={() => void answer(s.id, p, 'refused')}
                    disabled={busy}
                  >
                    {t('consent.refuse')}
                    <span className="eds-sr-only">
                      {' '}
                      {t('consent.forWhom', { purpose: p.title, name: s.fullName })}
                    </span>
                  </Button>
                )}
                {p.status === 'given' && (
                  <Button
                    variant="danger"
                    onClick={() => void answer(s.id, p, 'withdrawn')}
                    disabled={busy}
                  >
                    {t('consent.withdraw')}
                    <span className="eds-sr-only">
                      {' '}
                      {t('consent.forWhom', { purpose: p.title, name: s.fullName })}
                    </span>
                  </Button>
                )}
              </div>
            </section>
          ))}
        </Card>
      ))}
    </PageShell>
  );
}

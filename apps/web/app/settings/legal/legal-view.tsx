'use client';

import Link from 'next/link';
import { use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell } from '@edusaas/ui';
import { dateText, useAction, useResource } from '../../../lib/org';
import { regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';

interface LegalDocument {
  key: string;
  title: string;
  version: string;
  path: string;
  accepted: { at: string; by: string } | null;
  previous: { version: string; at: string; by: string }[];
}

/** The DPA and, for US organisations, the student-privacy terms (ADR 0015 section 8). */
export function LegalView() {
  use(browser('Legal terms are accepted for the organisation open in this tab.'));
  const { tenant, info, can, error: tenantError } = useTenant();
  const manage = !!info && can('tenant.settings.manage');
  const list = useResource<{ documents: LegalDocument[]; outstanding: number }>(
    tenant,
    manage ? '/v1/settings/legal' : null,
  );
  const { notice, error, busy, run } = useAction();
  const [read, setRead] = useState<Record<string, boolean>>({});
  if (!tenant) return null;

  const accept = (d: LegalDocument) =>
    void run(
      () =>
        regionApi(tenant, '/v1/settings/legal/accept', {
          method: 'POST',
          body: { document: d.key, version: d.version },
        }),
      t('lg.accepted', { title: d.title }),
      () => list.reload(),
    );

  return (
    <PageShell title={t('lg.title')}>
      <p>
        <Link href="/home">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('lg.title')}</h1>
      <p>{t('lg.intro')}</p>
      {(tenantError || list.error) && <Alert tone="error">{tenantError ?? list.error}</Alert>}
      {info && !manage && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div aria-live="polite">{notice && <Alert tone="success">{notice}</Alert>}</div>
      {error && <Alert tone="error">{error}</Alert>}
      {list.data && list.data.outstanding > 0 && (
        <Alert tone="warning">{t('lg.outstanding', { n: list.data.outstanding })}</Alert>
      )}

      {list.data?.documents.map((d) => (
        <Card key={d.key} title={d.title}>
          <p>
            {t('lg.version', { version: dateText(d.version) })} ·{' '}
            <a href={d.path} target="_blank" rel="noopener">
              {t('lg.read', { title: d.title })}
            </a>
          </p>
          {d.accepted ? (
            <p role="status">
              {t('lg.acceptedBy', {
                by: d.accepted.by,
                date: dateText(d.accepted.at.slice(0, 10)),
              })}
            </p>
          ) : (
            <>
              <label
                style={{ display: 'flex', gap: 8, alignItems: 'flex-start', margin: '12px 0' }}
              >
                <input
                  type="checkbox"
                  checked={!!read[d.key]}
                  onChange={(e) => setRead({ ...read, [d.key]: e.target.checked })}
                />
                <span>{t('lg.confirm', { title: d.title })}</span>
              </label>
              <Button disabled={busy || !read[d.key]} onClick={() => accept(d)}>
                {t('lg.accept', { title: d.title })}
              </Button>
            </>
          )}
          {d.previous.length > 0 && (
            <p style={{ color: 'var(--eds-color-text-muted)' }}>
              {t('lg.previous', {
                list: d.previous.map((p) => `${dateText(p.version)} (${p.by})`).join(', '),
              })}
            </p>
          )}
        </Card>
      ))}
    </PageShell>
  );
}

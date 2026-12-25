'use client';

import Link from 'next/link';
import { type FormEvent, use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, TextField } from '@edusaas/ui';
import { useAction, useResource } from '../../../lib/org';
import { regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';
import { TableRegion } from '../../hr/parts';

interface DomainState {
  domain: string | null;
  verified?: boolean;
  records?: { type: string; name: string; value: string }[];
}

/**
 * A custom domain (ADR 0015 section 3): the organisation adds a TXT record to prove
 * it holds the domain, then a CNAME pointing at us; the domain works once verified.
 */
export function DomainView() {
  use(browser('The custom domain belongs to the organisation open in this tab.'));
  const { tenant, info, can, error: tenantError } = useTenant();
  const manage = !!info && can('tenant.settings.manage');
  const state = useResource<DomainState>(tenant, manage ? '/v1/settings/custom-domain' : null);
  const { notice, error, busy, run } = useAction();
  const [domain, setDomain] = useState('');
  const [copied, setCopied] = useState<string | null>(null);
  if (!tenant) return null;
  const d = state.data;

  const save = (e: FormEvent) => {
    e.preventDefault();
    void run(
      () => regionApi(tenant, '/v1/settings/custom-domain', { method: 'PUT', body: { domain } }),
      t('cd.saved'),
      async () => {
        setDomain('');
        await state.reload();
      },
    );
  };
  const verify = () =>
    void run(
      () => regionApi(tenant, '/v1/settings/custom-domain/verify', { method: 'POST' }),
      t('cd.verified'),
      () => state.reload(),
    );
  const remove = () => {
    if (!window.confirm(t('cd.confirmRemove', { domain: d?.domain ?? '' }))) return;
    void run(
      () => regionApi(tenant, '/v1/settings/custom-domain', { method: 'DELETE' }),
      t('cd.removed'),
      () => state.reload(),
    );
  };
  const copy = (v: string) =>
    void navigator.clipboard
      ?.writeText(v)
      .then(() => setCopied(v))
      .catch(() => undefined);

  return (
    <PageShell title={t('cd.title')}>
      <p>
        <Link href="/home">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('cd.title')}</h1>
      <p>{t('cd.intro')}</p>
      {(tenantError || state.error) && <Alert tone="error">{tenantError ?? state.error}</Alert>}
      {info && !manage && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div aria-live="polite">{notice && <Alert tone="success">{notice}</Alert>}</div>
      {error && <Alert tone="error">{error}</Alert>}

      {d && !d.domain && (
        <Card title={t('cd.add')}>
          <form onSubmit={save}>
            <TextField
              label={t('cd.domain')}
              hint={t('cd.domainHint')}
              required
              inputMode="url"
              autoComplete="off"
              value={domain}
              onChange={(e) => setDomain(e.target.value)}
            />
            <Button type="submit" disabled={busy}>
              {t('cd.add')}
            </Button>
          </form>
        </Card>
      )}

      {d?.domain && (
        <Card title={d.domain}>
          <p role="status">{d.verified ? t('cd.live') : t('cd.pending')}</p>
          {!d.verified && <p>{t('cd.records')}</p>}
          <TableRegion label={t('cd.dnsRecords')}>
            <thead>
              <tr>
                <th scope="col">{t('cd.type')}</th>
                <th scope="col">{t('cd.name')}</th>
                <th scope="col">{t('cd.value')}</th>
              </tr>
            </thead>
            <tbody>
              {(d.records ?? []).map((r) => (
                <tr key={r.type}>
                  <td>{r.type}</td>
                  <td>
                    <code style={{ wordBreak: 'break-all' }}>{r.name}</code>
                  </td>
                  <td>
                    <code style={{ wordBreak: 'break-all' }}>{r.value}</code>{' '}
                    <Button variant="secondary" onClick={() => copy(r.value)}>
                      {copied === r.value
                        ? t('common.copied')
                        : t('cd.copyValue', { type: r.type })}
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </TableRegion>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 16 }}>
            {!d.verified && (
              <Button disabled={busy} onClick={verify}>
                {t('cd.verify')}
              </Button>
            )}
            <Button variant="danger" disabled={busy} onClick={remove}>
              {t('cd.remove')}
            </Button>
          </div>
        </Card>
      )}
    </PageShell>
  );
}

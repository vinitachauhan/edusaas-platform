'use client';

import Link from 'next/link';
import { type FormEvent, use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextField } from '@edusaas/ui';
import { branchOptions, dateText, useAction, useResource, useStructure } from '../../../lib/org';
import { regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';
import { TableRegion } from '../../hr/parts';

interface ApiKey {
  id: string;
  name: string;
  roleName: string;
  scopeType: 'tenant' | 'branch';
  branchId: string | null;
  keyPrefix: string;
  ipAllowlist: string[];
  expiresAt: string | null;
  lastUsedAt: string | null;
  lastUsedIp: string | null;
  revokedAt: string | null;
}

interface Role {
  id: string;
  name: string;
  allowed_scopes: string[];
  enabled: boolean;
}

const day = (iso: string | null) => (iso ? dateText(iso.slice(0, 10)) : t('common.never'));

/**
 * Enterprise API keys (ADR 0015 section 1). A key acts with one role's permissions,
 * minus those no key may hold; the key itself is shown once.
 */
export function ApiKeysView() {
  use(browser('API keys belong to the organisation open in this tab.'));
  const { tenant, info, can, error: tenantError } = useTenant();
  const manage = !!info && can('api_keys.manage');
  const { structure } = useStructure(tenant, manage);
  const branches = branchOptions(structure);
  const list = useResource<{ keys: ApiKey[] }>(tenant, manage ? '/v1/api-keys' : null);
  const roles = useResource<Role[]>(tenant, manage && can('roles.view') ? '/v1/roles' : null);
  const { notice, error, busy, run } = useAction();
  const [form, setForm] = useState({ name: '', roleId: '', scope: 'tenant', expires: '', ips: '' });
  const roleOptions = (roles.data ?? [])
    .filter(
      (r) => r.enabled && r.allowed_scopes.includes(form.scope === 'tenant' ? 'tenant' : 'branch'),
    )
    .map((r) => ({ value: r.id, label: r.name }));
  const roleId = roleOptions.some((o) => o.value === form.roleId)
    ? form.roleId
    : (roleOptions[0]?.value ?? '');
  const branchId = form.scope === 'tenant' ? null : form.scope;
  const preview = useResource<{ permissions: string[]; excluded: string[] }>(
    tenant,
    manage && roleId
      ? `/v1/api-keys/preview?roleId=${roleId}${branchId ? `&branchId=${branchId}` : ''}`
      : null,
  );
  const [key, setKey] = useState<{ name: string; key: string } | null>(null);
  const [copied, setCopied] = useState(false);
  if (!tenant) return null;
  const branchName = (id: string | null) => branches.find((b) => b.value === id)?.label ?? '';

  const create = (e: FormEvent) => {
    e.preventDefault();
    void run(
      () =>
        regionApi<{ apiKey: ApiKey; key: string }>(tenant, '/v1/api-keys', {
          method: 'POST',
          body: {
            name: form.name,
            roleId,
            branchId,
            expiresAt: form.expires ? new Date(`${form.expires}T23:59:59Z`).toISOString() : null,
            ipAllowlist: form.ips
              .split(/[\s,]+/)
              .map((s) => s.trim())
              .filter(Boolean),
          },
        }),
      undefined,
      async (r) => {
        setKey({ name: r.apiKey.name, key: r.key });
        setCopied(false);
        setForm({ ...form, name: '', ips: '', expires: '' });
        await list.reload();
      },
    );
  };

  const rotate = (k: ApiKey) => {
    if (!window.confirm(t('ak.confirmRotate', { name: k.name }))) return;
    void run(
      () =>
        regionApi<{ apiKey: ApiKey; key: string }>(tenant, `/v1/api-keys/${k.id}/rotate`, {
          method: 'POST',
        }),
      undefined,
      async (r) => {
        setKey({ name: r.apiKey.name, key: r.key });
        setCopied(false);
        await list.reload();
      },
    );
  };

  const revoke = (k: ApiKey) => {
    if (!window.confirm(t('ak.confirmRevoke', { name: k.name }))) return;
    void run(
      () => regionApi(tenant, `/v1/api-keys/${k.id}/revoke`, { method: 'POST' }),
      t('ak.revoked'),
      () => list.reload(),
    );
  };

  return (
    <PageShell title={t('ak.title')}>
      <p>
        <Link href="/home">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('ak.title')}</h1>
      <p>{t('ak.intro')}</p>
      {(tenantError || list.error) && <Alert tone="error">{tenantError ?? list.error}</Alert>}
      {info && !manage && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div aria-live="polite">{notice && <Alert tone="success">{notice}</Alert>}</div>
      {error && <Alert tone="error">{error}</Alert>}

      {key && (
        <Alert tone="warning">
          <p style={{ marginTop: 0 }}>{t('ak.keyOnce', { name: key.name })}</p>
          <p>
            <code style={{ wordBreak: 'break-all' }}>{key.key}</code>
          </p>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <Button
              variant="secondary"
              onClick={() =>
                void navigator.clipboard
                  ?.writeText(key.key)
                  .then(() => setCopied(true))
                  .catch(() => undefined)
              }
            >
              {copied ? t('common.copied') : t('common.copy')}
            </Button>
            <Button variant="secondary" onClick={() => setKey(null)}>
              {t('ak.keySaved')}
            </Button>
          </div>
        </Alert>
      )}

      {manage && list.data && (
        <Card title={t('ak.keys')}>
          {list.data.keys.length === 0 ? (
            <p>{t('ak.none')}</p>
          ) : (
            <TableRegion label={t('ak.keys')}>
              <thead>
                <tr>
                  <th scope="col">{t('ak.name')}</th>
                  <th scope="col">{t('ak.access')}</th>
                  <th scope="col">{t('ak.key')}</th>
                  <th scope="col">{t('ak.lastUsed')}</th>
                  <th scope="col">{t('common.actions')}</th>
                </tr>
              </thead>
              <tbody>
                {list.data.keys.map((k) => (
                  <tr key={k.id}>
                    <td>
                      {k.name}
                      {k.revokedAt && ` · ${t('ak.revokedTag')}`}
                      {!k.revokedAt && k.expiresAt && (
                        <>
                          <br />
                          {t('ak.expires', { date: day(k.expiresAt) })}
                        </>
                      )}
                    </td>
                    <td>
                      {k.roleName} ·{' '}
                      {k.scopeType === 'tenant' ? t('ak.wholeOrg') : branchName(k.branchId)}
                      {k.ipAllowlist.length > 0 && (
                        <>
                          <br />
                          {t('ak.onlyFrom', { list: k.ipAllowlist.join(', ') })}
                        </>
                      )}
                    </td>
                    <td>
                      <code>{k.keyPrefix}…</code>
                    </td>
                    <td>
                      {day(k.lastUsedAt)}
                      {k.lastUsedIp && ` · ${k.lastUsedIp}`}
                    </td>
                    <td>
                      {!k.revokedAt && (
                        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                          <Button variant="secondary" disabled={busy} onClick={() => rotate(k)}>
                            {t('ak.rotate', { name: k.name })}
                          </Button>
                          <Button variant="danger" disabled={busy} onClick={() => revoke(k)}>
                            {t('ak.revoke', { name: k.name })}
                          </Button>
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </TableRegion>
          )}
        </Card>
      )}

      {manage && list.data && (
        <Card title={t('ak.new')}>
          <form onSubmit={create}>
            <TextField
              label={t('ak.name')}
              hint={t('ak.nameHint')}
              required
              maxLength={80}
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
            />
            <SelectField
              label={t('ak.reach')}
              options={[
                { value: 'tenant', label: t('ak.wholeOrg') },
                ...branches.map((b) => ({ value: b.value, label: b.label })),
              ]}
              value={form.scope}
              onChange={(e) => setForm({ ...form, scope: e.target.value })}
            />
            <SelectField
              label={t('ak.role')}
              options={roleOptions}
              value={roleId}
              onChange={(e) => setForm({ ...form, roleId: e.target.value })}
            />
            {preview.data && (
              <div aria-live="polite">
                <p>{t('ak.willHold', { n: preview.data.permissions.length })}</p>
                {preview.data.excluded.length > 0 && (
                  <Alert tone="info">
                    <p style={{ marginTop: 0 }}>{t('ak.excludedIntro')}</p>
                    <ul>
                      {preview.data.excluded.map((p) => (
                        <li key={p}>
                          <code>{p}</code>
                        </li>
                      ))}
                    </ul>
                  </Alert>
                )}
              </div>
            )}
            <TextField
              label={t('ak.expiresOn')}
              hint={t('ak.expiresHint')}
              type="date"
              value={form.expires}
              onChange={(e) => setForm({ ...form, expires: e.target.value })}
            />
            <TextField
              label={t('ak.ips')}
              hint={t('ak.ipsHint')}
              value={form.ips}
              onChange={(e) => setForm({ ...form, ips: e.target.value })}
            />
            <Button type="submit" disabled={busy || !roleId}>
              {t('ak.create')}
            </Button>
          </form>
        </Card>
      )}
    </PageShell>
  );
}

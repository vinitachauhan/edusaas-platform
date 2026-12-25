'use client';

import Link from 'next/link';
import { type FormEvent, use, useId, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, TextField } from '@edusaas/ui';
import { useAction, useResource } from '../../lib/org';
import { type CurrentTenant, regionApi } from '../../lib/tenant';
import { useTenant } from '../../lib/use-tenant';

interface Purpose {
  id: string;
  key: string;
  title: string;
  description: string;
  version: number;
  required: boolean;
  archived: boolean;
}

/**
 * What the organisation asks consent for (Q10, ADR 0007 §9). Changing the wording
 * raises the version, and earlier answers show as given to an older version.
 */
export function PurposesView() {
  use(browser('Consent settings belong to the organisation open in this tab.'));
  const { tenant, info, can, error: tenantError } = useTenant();
  const allowed = !!info && can('consent.manage');
  const list = useResource<Purpose[]>(tenant, allowed ? '/v1/consent/purposes' : null);
  const [editing, setEditing] = useState<Purpose | 'new' | null>(null);

  if (!tenant) return null;
  return (
    <PageShell title={t('consent.purposes')}>
      <p>
        <Link href="/home">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('consent.purposes')}</h1>
      <p>{t('consent.purposesIntro')}</p>
      {(tenantError || list.error) && <Alert tone="error">{tenantError ?? list.error}</Alert>}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      {list.data && (
        <>
          {list.data.map((p) => (
            <Card key={p.id} title={`${p.title}${p.archived ? ` — ${t('common.archived')}` : ''}`}>
              <p style={{ whiteSpace: 'pre-wrap' }}>{p.description}</p>
              <p style={{ color: 'var(--eds-color-text-muted)' }}>
                {t('consent.version', { n: p.version })}
                {p.required && ` · ${t('consent.required')}`}
              </p>
              <Button variant="secondary" onClick={() => setEditing(p)}>
                {t('common.edit')}
                <span className="eds-sr-only"> {p.title}</span>
              </Button>
            </Card>
          ))}
          {!editing && <Button onClick={() => setEditing('new')}>{t('consent.newPurpose')}</Button>}
          {editing && (
            <PurposeEditor
              key={editing === 'new' ? 'new' : editing.id}
              tenant={tenant}
              purpose={editing === 'new' ? null : editing}
              onDone={() => {
                setEditing(null);
                return list.reload();
              }}
              onCancel={() => setEditing(null)}
            />
          )}
        </>
      )}
    </PageShell>
  );
}

function PurposeEditor({
  tenant,
  purpose,
  onDone,
  onCancel,
}: {
  tenant: CurrentTenant;
  purpose: Purpose | null;
  onDone: () => unknown;
  onCancel: () => void;
}) {
  const [f, setF] = useState({
    key: purpose?.key ?? '',
    title: purpose?.title ?? '',
    description: purpose?.description ?? '',
    required: purpose?.required ?? false,
  });
  const { error, busy, run } = useAction();
  const descId = useId();
  const reworded =
    !!purpose && (f.title !== purpose.title || f.description !== purpose.description);
  const save = (e: FormEvent) => {
    e.preventDefault();
    void run(
      () =>
        purpose
          ? regionApi(tenant, `/v1/consent/purposes/${purpose.id}`, {
              method: 'PATCH',
              body: { title: f.title, description: f.description, required: f.required },
            })
          : regionApi(tenant, '/v1/consent/purposes', { method: 'POST', body: f }),
      undefined,
      onDone,
    );
  };
  const archive = () =>
    run(
      () =>
        regionApi(tenant, `/v1/consent/purposes/${purpose!.id}`, {
          method: 'PATCH',
          body: { archived: !purpose!.archived },
        }),
      undefined,
      onDone,
    );
  return (
    <Card
      title={purpose ? t('consent.editPurpose', { name: purpose.title }) : t('consent.newPurpose')}
    >
      <form onSubmit={save}>
        {error && <Alert tone="error">{error}</Alert>}
        {!purpose && (
          <TextField
            label={t('consent.key')}
            hint={t('consent.keyHint')}
            value={f.key}
            onChange={(e) => setF({ ...f, key: e.target.value })}
            pattern="[a-z0-9_]{2,60}"
            required
          />
        )}
        <TextField
          label={t('consent.purposeTitle')}
          value={f.title}
          onChange={(e) => setF({ ...f, title: e.target.value })}
          maxLength={200}
          required
        />
        <div style={{ display: 'grid', gap: 4, marginBottom: 16 }}>
          <label htmlFor={descId} style={{ fontWeight: 600 }}>
            {t('consent.description')}
          </label>
          <span
            id={`${descId}-hint`}
            style={{ color: 'var(--eds-color-text-muted)', fontSize: 14 }}
          >
            {t('consent.descriptionHint')}
          </span>
          <textarea
            id={descId}
            aria-describedby={`${descId}-hint`}
            value={f.description}
            onChange={(e) => setF({ ...f, description: e.target.value })}
            rows={6}
            maxLength={4000}
            required
            style={{
              font: 'inherit',
              padding: 8,
              borderRadius: 'var(--eds-radius)',
              border: '1px solid var(--eds-color-border)',
            }}
          />
        </div>
        <label
          style={{ display: 'flex', gap: 8, alignItems: 'center', minHeight: 44, marginBottom: 16 }}
        >
          <input
            type="checkbox"
            checked={f.required}
            onChange={(e) => setF({ ...f, required: e.target.checked })}
          />
          {t('consent.requiredLabel')}
        </label>
        {reworded && (
          <Alert tone="warning">{t('consent.rewordWarning', { n: purpose.version + 1 })}</Alert>
        )}
        <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
          <Button type="submit" disabled={busy}>
            {t('common.save')}
          </Button>
          {purpose && (
            <Button variant="secondary" onClick={() => void archive()} disabled={busy}>
              {purpose.archived ? t('setup.groups.restore') : t('setup.groups.archive')}
            </Button>
          )}
          <Button variant="secondary" onClick={onCancel}>
            {t('common.cancel')}
          </Button>
        </div>
      </form>
    </Card>
  );
}

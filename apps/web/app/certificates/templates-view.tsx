'use client';

import Link from 'next/link';
import { type FormEvent, use, useId, useState } from 'react';
import { browser } from 'react-dom';
import {
  CERTIFICATE_PLACEHOLDERS,
  type CertificateValues,
  renderCertificate,
  unknownPlaceholders,
} from '@edusaas/domain';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextField } from '@edusaas/ui';
import { CertificateBlocks } from '../../components/certificate-blocks';
import { useAction, useResource } from '../../lib/org';
import { type CurrentTenant, regionApi } from '../../lib/tenant';
import { useTenant } from '../../lib/use-tenant';

type Kind = 'id_card' | 'bonafide' | 'transfer_certificate';
interface Template {
  id: string;
  kind: Kind;
  name: string;
  title: string;
  body: string;
  archived: boolean;
}
const KINDS: Kind[] = ['id_card', 'bonafide', 'transfer_certificate'];

/** Sample values for the preview, so the layout can be checked before issuing. */
const SAMPLE: CertificateValues = {
  'organisation.name': 'Green Valley School',
  'branch.name': 'Main campus',
  'branch.address': '12 Lake Road',
  'student.name': 'Asha Verma',
  'student.admissionNo': '1042',
  'student.rollNo': '7',
  'student.dateOfBirth': '4 March 2014',
  'student.gender': 'Female',
  'student.admittedOn': '1 April 2020',
  'student.bloodGroup': 'B+',
  'student.phone': '98xxxxxx10',
  'student.address': '4 Park Street',
  group: 'Class 6 Section A',
  academicYear: '2026-27',
  'guardian.name': 'Ravi Verma',
  'guardian.phone': '98xxxxxx11',
  serial: 'BC-0001',
  issuedOn: '24 December 2026',
  reason: 'a passport application',
  leavingDate: '31 March 2027',
  conduct: 'Good',
};

/** Certificate and ID card templates (ADR 0007 §8). */
export function TemplatesView() {
  use(browser('Templates belong to the organisation open in this tab.'));
  const { tenant, info, can, error: tenantError } = useTenant();
  const allowed = !!info && can('documents.issue');
  const list = useResource<Template[]>(tenant, allowed ? '/v1/certificate-templates' : null);
  const [editing, setEditing] = useState<Template | 'new' | null>(null);

  if (!tenant) return null;
  return (
    <PageShell title={t('cert.templates')}>
      <p>
        <Link href="/home">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('cert.templates')}</h1>
      <p>{t('cert.templatesIntro')}</p>
      {(tenantError || list.error) && <Alert tone="error">{tenantError ?? list.error}</Alert>}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      {list.data && (
        <>
          <table className="eds-table">
            <thead>
              <tr>
                <th scope="col">{t('cert.name')}</th>
                <th scope="col">{t('cert.kind')}</th>
                <th scope="col">
                  <span className="eds-sr-only">{t('common.actions')}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {list.data.map((x) => (
                <tr key={x.id}>
                  <td>
                    {x.name}
                    {x.archived && ` — ${t('common.archived')}`}
                  </td>
                  <td>{t(`cert.kind.${x.kind}`)}</td>
                  <td>
                    <Button variant="secondary" onClick={() => setEditing(x)}>
                      {t('common.edit')}
                      <span className="eds-sr-only"> {x.name}</span>
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {!editing && can('documents.issue') && (
            <Button onClick={() => setEditing('new')} style={{ marginTop: 16 }}>
              {t('cert.newTemplate')}
            </Button>
          )}
          {editing && (
            <Editor
              key={editing === 'new' ? 'new' : editing.id}
              tenant={tenant}
              template={editing === 'new' ? null : editing}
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

function Editor({
  tenant,
  template,
  onDone,
  onCancel,
}: {
  tenant: CurrentTenant;
  template: Template | null;
  onDone: () => unknown;
  onCancel: () => void;
}) {
  const [f, setF] = useState({
    kind: template?.kind ?? ('bonafide' as Kind),
    name: template?.name ?? '',
    title: template?.title ?? '',
    body: template?.body ?? '# {{organisation.name}}\n\n',
  });
  const { error, busy, run } = useAction();
  const bodyId = useId();
  const unknown = unknownPlaceholders(f.body);
  const save = (e: FormEvent) => {
    e.preventDefault();
    void run(
      () =>
        template
          ? regionApi(tenant, `/v1/certificate-templates/${template.id}`, {
              method: 'PATCH',
              body: { name: f.name, title: f.title, body: f.body },
            })
          : regionApi(tenant, '/v1/certificate-templates', { method: 'POST', body: f }),
      undefined,
      onDone,
    );
  };
  const archive = () =>
    run(
      () =>
        regionApi(tenant, `/v1/certificate-templates/${template!.id}`, {
          method: 'PATCH',
          body: { archived: !template!.archived },
        }),
      undefined,
      onDone,
    );

  return (
    <Card
      title={template ? t('cert.editTemplate', { name: template.name }) : t('cert.newTemplate')}
    >
      <div
        style={{
          display: 'grid',
          gap: 24,
          gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))',
        }}
      >
        <form onSubmit={save}>
          {error && <Alert tone="error">{error}</Alert>}
          {!template && (
            <SelectField
              label={t('cert.kind')}
              value={f.kind}
              options={KINDS.map((k) => ({ value: k, label: t(`cert.kind.${k}`) }))}
              onChange={(e) => setF({ ...f, kind: e.target.value as Kind })}
            />
          )}
          <TextField
            label={t('cert.name')}
            value={f.name}
            onChange={(e) => setF({ ...f, name: e.target.value })}
            maxLength={120}
            required
          />
          <TextField
            label={t('cert.docTitle')}
            value={f.title}
            onChange={(e) => setF({ ...f, title: e.target.value })}
            maxLength={200}
            required
          />
          <div style={{ display: 'grid', gap: 4, marginBottom: 16 }}>
            <label htmlFor={bodyId} style={{ fontWeight: 600 }}>
              {t('cert.body')}
            </label>
            <span
              id={`${bodyId}-hint`}
              style={{ color: 'var(--eds-color-text-muted)', fontSize: 14 }}
            >
              {t('cert.bodyHint')}
            </span>
            <textarea
              id={bodyId}
              aria-describedby={`${bodyId}-hint${unknown.length ? ` ${bodyId}-err` : ''}`}
              aria-invalid={unknown.length > 0}
              value={f.body}
              onChange={(e) => setF({ ...f, body: e.target.value })}
              rows={14}
              maxLength={20000}
              required
              style={{
                font: 'inherit',
                fontFamily: 'ui-monospace, monospace',
                padding: 8,
                borderRadius: 'var(--eds-radius)',
                border: '1px solid var(--eds-color-border)',
              }}
            />
            {unknown.length > 0 && (
              <span id={`${bodyId}-err`} style={{ color: 'var(--eds-color-danger)' }}>
                {t('cert.unknownPlaceholders', { names: unknown.join(', ') })}
              </span>
            )}
          </div>
          <details style={{ marginBottom: 16 }}>
            <summary>{t('cert.placeholders')}</summary>
            <ul style={{ columns: 2 }}>
              {CERTIFICATE_PLACEHOLDERS.map((p) => (
                <li key={p}>
                  <code>{`{{${p}}}`}</code>
                </li>
              ))}
            </ul>
          </details>
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
            <Button type="submit" disabled={busy || unknown.length > 0}>
              {t('common.save')}
            </Button>
            {template && (
              <Button variant="secondary" onClick={() => void archive()} disabled={busy}>
                {template.archived ? t('setup.groups.restore') : t('setup.groups.archive')}
              </Button>
            )}
            <Button variant="secondary" onClick={onCancel}>
              {t('common.cancel')}
            </Button>
          </div>
        </form>
        <section aria-labelledby={`${bodyId}-preview`}>
          <h3 id={`${bodyId}-preview`}>{t('cert.preview')}</h3>
          <div
            style={{
              border: '1px solid var(--eds-color-border)',
              borderRadius: 8,
              padding: f.kind === 'id_card' ? 12 : 32,
              background: '#fff',
              color: '#111',
              ...(f.kind === 'id_card' ? { width: 324, minHeight: 204, fontSize: 11 } : {}),
            }}
          >
            <CertificateBlocks
              blocks={renderCertificate(f.body, SAMPLE)}
              compact={f.kind === 'id_card'}
            />
          </div>
        </section>
      </div>
    </Card>
  );
}

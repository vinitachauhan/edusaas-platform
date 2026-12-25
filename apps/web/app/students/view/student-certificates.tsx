'use client';

import Link from 'next/link';
import { type FormEvent, useState } from 'react';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, SelectField, TextField } from '@edusaas/ui';
import { useAction, useResource } from '../../../lib/org';
import { type CurrentTenant, regionApi } from '../../../lib/tenant';
import type { StudentRecord } from './student-profile';

interface Template {
  id: string;
  kind: 'id_card' | 'bonafide' | 'transfer_certificate';
  name: string;
  archived: boolean;
}

/** ID cards, bonafide and transfer certificates issued from templates (ADR 0007 §8). */
export function StudentCertificates({
  tenant,
  s,
  onChanged,
}: {
  tenant: CurrentTenant;
  s: StudentRecord;
  onChanged: () => unknown;
}) {
  const templates = useResource<Template[]>(
    tenant,
    s.can.issue ? '/v1/certificate-templates' : null,
  );
  const live = (templates.data ?? []).filter((x) => !x.archived);
  const [templateId, setTemplateId] = useState('');
  const [reason, setReason] = useState('');
  const [conduct, setConduct] = useState('');
  const [leavingDate, setLeavingDate] = useState('');
  const { notice, error, busy, run } = useAction();
  const chosen = live.find((x) => x.id === templateId) ?? live[0];
  const isTc = chosen?.kind === 'transfer_certificate';

  const issue = (e: FormEvent) => {
    e.preventDefault();
    if (!chosen) return;
    if (isTc && !window.confirm(t('cert.confirmTc', { name: s.fullName }))) return;
    void run(
      () =>
        regionApi<{ id: string; serial: string }>(tenant, `/v1/students/${s.id}/certificates`, {
          method: 'POST',
          body: {
            templateId: chosen.id,
            reason: reason || null,
            ...(isTc ? { conduct: conduct || null, leavingDate: leavingDate || undefined } : {}),
          },
        }),
      undefined,
      () => {
        setReason('');
        return onChanged();
      },
    );
  };

  if (!s.certificates.length && !s.can.issue) return null;
  return (
    <Card title={t('cert.title')} headingLevel={2}>
      <div role="status" aria-live="polite">
        {notice && <Alert tone="success">{notice}</Alert>}
      </div>
      {(error || templates.error) && <Alert tone="error">{error ?? templates.error}</Alert>}
      {s.certificates.length ? (
        <ul style={{ paddingInlineStart: 20 }}>
          {s.certificates.map((c) => (
            <li key={c.id} style={{ margin: '6px 0' }}>
              <Link href={`/certificates/view?id=${c.id}`}>
                {c.title} ({c.serial})
              </Link>{' '}
              · {new Date(c.issuedAt).toLocaleDateString()}
              {c.revoked && <strong> · {t('cert.revoked')}</strong>}
            </li>
          ))}
        </ul>
      ) : (
        <p>{t('cert.none')}</p>
      )}
      {s.can.issue && live.length > 0 && s.status === 'active' && (
        <form onSubmit={issue} style={{ marginTop: 16 }}>
          <h3>{t('cert.issue')}</h3>
          <SelectField
            label={t('cert.template')}
            value={chosen?.id ?? ''}
            options={live.map((x) => ({
              value: x.id,
              label: `${x.name} (${t(`cert.kind.${x.kind}`)})`,
            }))}
            onChange={(e) => setTemplateId(e.target.value)}
          />
          <TextField
            label={t('cert.reason')}
            hint={t('common.optional')}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            maxLength={300}
          />
          {isTc && (
            <>
              <Alert tone="warning">{t('cert.tcWarning')}</Alert>
              <TextField
                label={t('cert.leavingDate')}
                hint={t('cert.leavingDateHint')}
                type="date"
                value={leavingDate}
                onChange={(e) => setLeavingDate(e.target.value)}
              />
              <TextField
                label={t('cert.conduct')}
                hint={t('common.optional')}
                value={conduct}
                onChange={(e) => setConduct(e.target.value)}
                maxLength={100}
              />
            </>
          )}
          <Button type="submit" disabled={busy} variant={isTc ? 'danger' : 'primary'}>
            {t('cert.issueButton')}
          </Button>
        </form>
      )}
      {s.can.issue && (
        <p style={{ marginTop: 12 }}>
          <Link href="/certificates">{t('cert.manageTemplates')}</Link>
        </p>
      )}
    </Card>
  );
}

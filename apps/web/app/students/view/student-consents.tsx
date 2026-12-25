'use client';

import { type FormEvent, useState } from 'react';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, SelectField, TextField } from '@edusaas/ui';
import { useAction, useResource } from '../../../lib/org';
import { type CurrentTenant, regionApi } from '../../../lib/tenant';
import type { StudentRecord } from './student-profile';

export interface PurposeState {
  id: string;
  title: string;
  description: string;
  version: number;
  required: boolean;
  status: 'pending' | 'given' | 'refused' | 'withdrawn';
  outdated: boolean;
  givenBy: string | null;
  method: string | null;
  at: string | null;
}
interface Consents {
  purposes: PurposeState[];
  history: {
    id: string;
    purpose: string;
    status: string;
    version: number;
    givenBy: string;
    method: string;
    note: string | null;
    at: string;
  }[];
}

export const consentStatus = (p: Pick<PurposeState, 'status' | 'outdated'>) =>
  p.outdated ? t('consent.status.outdated') : t(`consent.status.${p.status}`);

const RELATIONS = ['mother', 'father', 'guardian', 'grandparent', 'self', 'other'] as const;

/** Consent per purpose (Q10, ADR 0007 §9): online answers and paper records, append-only. */
export function StudentConsents({ tenant, s }: { tenant: CurrentTenant; s: StudentRecord }) {
  const data = useResource<Consents>(tenant, `/v1/students/${s.id}/consents`);
  const [f, setF] = useState({
    purposeId: '',
    status: 'given',
    givenByName: '',
    relationship: 'mother',
    method: 'paper',
    evidenceDocumentId: '',
    note: '',
  });
  const [open, setOpen] = useState(false);
  const { notice, error, busy, run } = useAction();
  const purposes = data.data?.purposes ?? [];
  const purposeId = f.purposeId || purposes[0]?.id || '';
  const forms = s.documents.filter((d) => d.category === 'consent_form');

  const record = (e: FormEvent) => {
    e.preventDefault();
    void run(
      () =>
        regionApi(tenant, `/v1/students/${s.id}/consents`, {
          method: 'POST',
          body: {
            purposeId,
            status: f.status,
            givenByName: f.givenByName,
            relationship: f.relationship,
            method: f.method,
            evidenceDocumentId: f.evidenceDocumentId || undefined,
            note: f.note || null,
          },
        }),
      t('consent.recorded'),
      () => {
        setOpen(false);
        return data.reload();
      },
    );
  };

  return (
    <Card title={t('consent.title')} headingLevel={2}>
      <div role="status" aria-live="polite">
        {notice && <Alert tone="success">{notice}</Alert>}
      </div>
      {(error || data.error) && <Alert tone="error">{error ?? data.error}</Alert>}
      {purposes.length > 0 && (
        <table className="eds-table">
          <thead>
            <tr>
              <th scope="col">{t('consent.purpose')}</th>
              <th scope="col">{t('consent.answer')}</th>
              <th scope="col">{t('consent.by')}</th>
            </tr>
          </thead>
          <tbody>
            {purposes.map((p) => (
              <tr key={p.id}>
                <td>
                  {p.title}
                  {p.required && ` (${t('consent.required')})`}
                </td>
                <td>{consentStatus(p)}</td>
                <td>
                  {p.givenBy
                    ? `${p.givenBy} · ${t(`consent.method.${p.method as 'online'}`)} · ${new Date(p.at!).toLocaleDateString()}`
                    : '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {s.can.consent && !open && purposes.length > 0 && (
        <Button variant="secondary" onClick={() => setOpen(true)} style={{ marginTop: 12 }}>
          {t('consent.recordPaper')}
        </Button>
      )}
      {open && (
        <form onSubmit={record} style={{ marginTop: 16 }}>
          <h3>{t('consent.recordPaper')}</h3>
          <SelectField
            label={t('consent.purpose')}
            value={purposeId}
            options={purposes.map((p) => ({ value: p.id, label: p.title }))}
            onChange={(e) => setF({ ...f, purposeId: e.target.value })}
          />
          <SelectField
            label={t('consent.answer')}
            value={f.status}
            options={(['given', 'refused', 'withdrawn'] as const).map((v) => ({
              value: v,
              label: t(`consent.status.${v}`),
            }))}
            onChange={(e) => setF({ ...f, status: e.target.value })}
          />
          <TextField
            label={t('consent.givenBy')}
            value={f.givenByName}
            onChange={(e) => setF({ ...f, givenByName: e.target.value })}
            maxLength={200}
            required
          />
          <SelectField
            label={t('students.relationship')}
            value={f.relationship}
            options={RELATIONS.map((v) => ({
              value: v,
              label: v === 'self' ? t('consent.self') : t(`people.relationship.${v}`),
            }))}
            onChange={(e) => setF({ ...f, relationship: e.target.value })}
          />
          <SelectField
            label={t('consent.methodLabel')}
            value={f.method}
            options={(['paper', 'verbal'] as const).map((v) => ({
              value: v,
              label: t(`consent.method.${v}`),
            }))}
            onChange={(e) => setF({ ...f, method: e.target.value })}
          />
          {forms.length > 0 && (
            <SelectField
              label={t('consent.evidence')}
              hint={t('consent.evidenceHint')}
              value={f.evidenceDocumentId}
              options={[
                { value: '', label: t('common.none') },
                ...forms.map((d) => ({ value: d.id, label: d.title ?? d.filename })),
              ]}
              onChange={(e) => setF({ ...f, evidenceDocumentId: e.target.value })}
            />
          )}
          <TextField
            label={t('consent.note')}
            hint={t('common.optional')}
            value={f.note}
            onChange={(e) => setF({ ...f, note: e.target.value })}
            maxLength={1000}
          />
          <div style={{ display: 'flex', gap: 12 }}>
            <Button type="submit" disabled={busy}>
              {t('common.save')}
            </Button>
            <Button variant="secondary" onClick={() => setOpen(false)}>
              {t('common.cancel')}
            </Button>
          </div>
        </form>
      )}
      {data.data && data.data.history.length > 0 && (
        <details style={{ marginTop: 16 }}>
          <summary>{t('consent.history', { n: data.data.history.length })}</summary>
          <ul>
            {data.data.history.map((h) => (
              <li key={h.id}>
                {new Date(h.at).toLocaleString()} · {h.purpose} (v{h.version}) ·{' '}
                {t(`consent.status.${h.status as 'given'}`)} · {h.givenBy} ·{' '}
                {t(`consent.method.${h.method as 'online'}`)}
                {h.note && ` — ${h.note}`}
              </li>
            ))}
          </ul>
        </details>
      )}
    </Card>
  );
}

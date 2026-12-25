'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { type FormEvent, use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextField } from '@edusaas/ui';
import { dateText, groupOptions, useAction, useResource, useStructure } from '../../../lib/org';
import { genderText, relationshipText } from '../../../lib/people';
import { regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';
import { type Stage, sourceText, stageText } from '../stages';

interface Enquiry {
  id: string;
  number: number;
  branchId: string;
  groupId: string | null;
  group: string | null;
  childName: string;
  dateOfBirth: string | null;
  gender: string | null;
  guardianName: string;
  guardianPhone: string | null;
  guardianEmail: string | null;
  relationship: string | null;
  source: string | null;
  stage: Stage;
  next: Stage[];
  visitAt: string | null;
  testAt: string | null;
  testScore: number | null;
  offerExpiresOn: string | null;
  notes: string | null;
  studentId: string | null;
  createdAt: string;
  events: {
    from: Stage | null;
    to: Stage;
    note: string | null;
    at: string;
    actor: string | null;
  }[];
  canManage: boolean;
}

/** `datetime-local` works in local time; the API takes an ISO instant. */
const toLocal = (iso: string | null) => {
  if (!iso) return '';
  const d = new Date(iso);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
};
const fromLocal = (v: string) => (v ? new Date(v).toISOString() : null);

/** One enquiry: details, schedule, history, and moving it on (ADR 0007 §7). */
export function EnquiryView() {
  use(browser('Admissions belong to the organisation open in this tab.'));
  const id = useSearchParams().get('id');
  const { tenant, info, can, error: tenantError } = useTenant();
  const record = useResource<Enquiry>(tenant, info && id ? `/v1/admissions/${id}` : null);
  const { structure } = useStructure(tenant, !!info && can('org.structure.view'));
  const [stage, setStage] = useState<Stage | ''>('');
  const [note, setNote] = useState('');
  const [groupId, setGroupId] = useState('');
  const [admissionNo, setAdmissionNo] = useState('');
  const [plan, setPlan] = useState<{
    visitAt: string;
    testAt: string;
    testScore: string;
    offerExpiresOn: string;
    notes: string;
  } | null>(null);
  const { notice, error, busy, run } = useAction();

  if (!tenant) return null;
  const e = record.data;
  const words = info?.tenant.terminology;
  const target = (stage || e?.next[0] || '') as Stage | '';

  const move = (ev: FormEvent) => {
    ev.preventDefault();
    if (!e || !target) return;
    if (target === 'admitted' && !window.confirm(t('adm.confirmAdmit', { name: e.childName })))
      return;
    void run(
      () =>
        regionApi<{ studentId: string | null }>(tenant, `/v1/admissions/${e.id}/stage`, {
          method: 'POST',
          body: {
            stage: target,
            note: note || null,
            ...(target === 'admitted'
              ? { groupId: groupId || e.groupId || undefined, admissionNo: admissionNo || null }
              : {}),
          },
        }),
      t('adm.moved', { stage: stageText(target) }),
      () => {
        setStage('');
        setNote('');
        return record.reload();
      },
    );
  };
  const savePlan = (ev: FormEvent) => {
    ev.preventDefault();
    if (!e || !plan) return;
    void run(
      () =>
        regionApi(tenant, `/v1/admissions/${e.id}`, {
          method: 'PATCH',
          body: {
            visitAt: fromLocal(plan.visitAt),
            testAt: fromLocal(plan.testAt),
            testScore: plan.testScore === '' ? null : Number(plan.testScore),
            offerExpiresOn: plan.offerExpiresOn || null,
            notes: plan.notes || null,
          },
        }),
      t('common.saved'),
      () => {
        setPlan(null);
        return record.reload();
      },
    );
  };

  return (
    <PageShell title={e ? `#${e.number} ${e.childName}` : t('adm.enquiry')}>
      <p>
        <Link href="/admissions">{t('adm.back')}</Link>
      </p>
      {(tenantError || record.error) && <Alert tone="error">{tenantError ?? record.error}</Alert>}
      {!id && <Alert tone="error">{t('common.notFound')}</Alert>}
      {id && !e && !record.error && <p>{t('common.loading')}</p>}
      {e && (
        <>
          <h1 style={{ fontSize: 26, marginBottom: 4 }}>
            #{e.number} {e.childName}
          </h1>
          <p style={{ marginTop: 0 }}>
            <strong>{stageText(e.stage)}</strong>
            {e.group && ` · ${e.group}`} · {sourceText(e.source)}
          </p>
          <div role="status" aria-live="polite">
            {notice && <Alert tone="success">{notice}</Alert>}
          </div>
          {error && <Alert tone="error">{error}</Alert>}
          {e.studentId && (
            <Alert tone="success">
              {t('adm.admittedAs', { word: words?.student.singular ?? '' })}{' '}
              <Link href={`/students/view?id=${e.studentId}`}>{t('adm.openRecord')}</Link>
            </Alert>
          )}

          <Card title={t('adm.details')} headingLevel={2}>
            <dl
              style={{ display: 'grid', gridTemplateColumns: 'max-content 1fr', gap: '6px 16px' }}
            >
              <dt>{t('students.dob')}</dt>
              <dd>{dateText(e.dateOfBirth)}</dd>
              <dt>{t('students.gender')}</dt>
              <dd>{genderText(e.gender)}</dd>
              <dt>{words?.guardian.singular}</dt>
              <dd>
                {e.guardianName}
                {e.relationship && ` (${relationshipText(e.relationship)})`}
              </dd>
              <dt>{t('students.phone')}</dt>
              <dd>{e.guardianPhone ?? '—'}</dd>
              <dt>{t('students.email')}</dt>
              <dd>{e.guardianEmail ?? '—'}</dd>
              <dt>{t('adm.visitAt')}</dt>
              <dd>{e.visitAt ? new Date(e.visitAt).toLocaleString() : '—'}</dd>
              <dt>{t('adm.testAt')}</dt>
              <dd>{e.testAt ? new Date(e.testAt).toLocaleString() : '—'}</dd>
              <dt>{t('adm.testScore')}</dt>
              <dd>{e.testScore ?? '—'}</dd>
              <dt>{t('adm.offerExpires')}</dt>
              <dd>{dateText(e.offerExpiresOn)}</dd>
              <dt>{t('adm.notes')}</dt>
              <dd style={{ whiteSpace: 'pre-wrap' }}>{e.notes ?? '—'}</dd>
            </dl>
            {e.canManage && e.stage !== 'admitted' && !plan && (
              <Button
                variant="secondary"
                onClick={() =>
                  setPlan({
                    visitAt: toLocal(e.visitAt),
                    testAt: toLocal(e.testAt),
                    testScore: e.testScore === null ? '' : String(e.testScore),
                    offerExpiresOn: e.offerExpiresOn ?? '',
                    notes: e.notes ?? '',
                  })
                }
              >
                {t('adm.editPlan')}
              </Button>
            )}
            {plan && (
              <form onSubmit={savePlan}>
                <TextField
                  label={t('adm.visitAt')}
                  type="datetime-local"
                  value={plan.visitAt}
                  onChange={(x) => setPlan({ ...plan, visitAt: x.target.value })}
                />
                <TextField
                  label={t('adm.testAt')}
                  type="datetime-local"
                  value={plan.testAt}
                  onChange={(x) => setPlan({ ...plan, testAt: x.target.value })}
                />
                <TextField
                  label={t('adm.testScore')}
                  type="number"
                  min={0}
                  max={9999}
                  step="0.01"
                  value={plan.testScore}
                  onChange={(x) => setPlan({ ...plan, testScore: x.target.value })}
                />
                <TextField
                  label={t('adm.offerExpires')}
                  type="date"
                  value={plan.offerExpiresOn}
                  onChange={(x) => setPlan({ ...plan, offerExpiresOn: x.target.value })}
                />
                <TextField
                  label={t('adm.notes')}
                  value={plan.notes}
                  onChange={(x) => setPlan({ ...plan, notes: x.target.value })}
                  maxLength={4000}
                />
                <div style={{ display: 'flex', gap: 12 }}>
                  <Button type="submit" disabled={busy}>
                    {t('common.save')}
                  </Button>
                  <Button variant="secondary" onClick={() => setPlan(null)}>
                    {t('common.cancel')}
                  </Button>
                </div>
              </form>
            )}
          </Card>

          {e.canManage && e.next.length > 0 && (
            <Card title={t('adm.moveOn')} headingLevel={2}>
              <form onSubmit={move}>
                <SelectField
                  label={t('adm.nextStage')}
                  value={target}
                  options={e.next.map((s) => ({ value: s, label: stageText(s) }))}
                  onChange={(x) => setStage(x.target.value as Stage)}
                />
                {target === 'admitted' && (
                  <>
                    <SelectField
                      label={t('adm.joinGroup')}
                      value={groupId || e.groupId || ''}
                      options={[
                        { value: '', label: t('common.choose') },
                        ...groupOptions(structure, e.branchId),
                      ]}
                      onChange={(x) => setGroupId(x.target.value)}
                      required
                    />
                    <TextField
                      label={t('students.admissionNo')}
                      hint={t('students.admissionNoHint')}
                      value={admissionNo}
                      onChange={(x) => setAdmissionNo(x.target.value)}
                      maxLength={40}
                    />
                  </>
                )}
                <TextField
                  label={t('adm.note')}
                  hint={t('common.optional')}
                  value={note}
                  onChange={(x) => setNote(x.target.value)}
                  maxLength={2000}
                />
                <Button
                  type="submit"
                  variant={target === 'rejected' || target === 'withdrawn' ? 'danger' : 'primary'}
                  disabled={busy || (target === 'admitted' && !(groupId || e.groupId))}
                >
                  {t('adm.moveTo', { stage: target ? stageText(target) : '' })}
                </Button>
              </form>
            </Card>
          )}

          <Card title={t('adm.historyTitle')} headingLevel={2}>
            <ol>
              {e.events.map((ev, i) => (
                <li key={i} style={{ margin: '6px 0' }}>
                  {new Date(ev.at).toLocaleString()} · {ev.from ? `${stageText(ev.from)} → ` : ''}
                  {stageText(ev.to)}
                  {ev.actor && ` · ${ev.actor}`}
                  {ev.note && ` — ${ev.note}`}
                </li>
              ))}
            </ol>
          </Card>
        </>
      )}
    </PageShell>
  );
}

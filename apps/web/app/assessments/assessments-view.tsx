'use client';

import Link from 'next/link';
import { use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextField } from '@edusaas/ui';
import { ASSESSMENT_KINDS, type Assessment, kindLabel, num } from '../../lib/assessment';
import { dateText, groupOptions, useAction, useResource, useStructure } from '../../lib/org';
import { regionApi } from '../../lib/tenant';
import { useTenant } from '../../lib/use-tenant';

interface Paper {
  subjectId: string;
  name: string;
  maxMarks: string;
  examDate: string;
  startsAt: string;
  endsAt: string;
}

const emptyPaper: Paper = {
  subjectId: '',
  name: 'Theory',
  maxMarks: '100',
  examDate: '',
  startsAt: '',
  endsAt: '',
};

/** Assessments of the current year with their papers: the exam schedule (ADR 0009 §1). */
export function AssessmentsView() {
  use(browser('Assessments belong to the organisation open in this tab.'));
  const { tenant, info, can, error: tenantError } = useTenant();
  const allowed = !!info && can('assessments.view');
  const manage = can('assessments.manage');
  const marksStaff = [
    'marks.enter',
    'marks.moderate',
    'marks.approve',
    'marks.edit_after_lock',
  ].some(can);
  const { structure } = useStructure(tenant, allowed && manage);
  const [groupId, setGroupId] = useState('');
  const list = useResource<{
    academicYear: { id: string; name: string };
    assessments: Assessment[];
  }>(tenant, allowed ? `/v1/assessments${groupId ? `?groupId=${groupId}` : ''}` : null);
  const { notice, error, busy, run } = useAction();
  const [form, setForm] = useState({
    groupId: '',
    name: '',
    kind: 'exam',
    startsOn: '',
    endsOn: '',
    lockOn: '',
  });
  const [papers, setPapers] = useState<Record<string, Paper>>({});
  if (!tenant) return null;

  const groups = groupOptions(structure);
  const subjects = (structure?.subjects ?? []).map((s) => ({ value: s.id, label: s.name }));
  const create = () =>
    run(
      () =>
        regionApi(tenant, '/v1/assessments', {
          method: 'POST',
          body: {
            groupId: form.groupId,
            name: form.name,
            kind: form.kind,
            startsOn: form.startsOn,
            endsOn: form.endsOn || null,
            lockOn: form.lockOn || null,
          },
        }),
      t('assessment.created'),
      () => {
        setForm({ ...form, name: '' });
        return list.reload();
      },
    );
  const addPaper = (a: Assessment) => {
    const p = papers[a.id] ?? emptyPaper;
    return run(
      () =>
        regionApi(tenant, `/v1/assessments/${a.id}/components`, {
          method: 'POST',
          body: {
            subjectId: p.subjectId,
            name: p.name || 'Theory',
            maxMarks: Number(p.maxMarks),
            examDate: p.examDate || null,
            startsAt: p.startsAt || null,
            endsAt: p.endsAt || null,
          },
        }),
      t('assessment.paperAdded'),
      () => {
        setPapers({ ...papers, [a.id]: { ...emptyPaper } });
        return list.reload();
      },
    );
  };
  const setPaper = (id: string, patch: Partial<Paper>) =>
    setPapers({ ...papers, [id]: { ...(papers[id] ?? emptyPaper), ...patch } });

  return (
    <PageShell title={t('assessment.title')}>
      <p style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
        <Link href="/marks">{t('marks.title')}</Link>
        {can('results.view') && <Link href="/results">{t('results.title')}</Link>}
        <Link href="/grading">{t('grading.title')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('assessment.title')}</h1>
      <p>{t('assessment.intro')}</p>
      {(tenantError || list.error) && <Alert tone="error">{tenantError ?? list.error}</Alert>}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div role="status" aria-live="polite">
        {notice && <Alert tone="success">{notice}</Alert>}
      </div>
      {error && <Alert tone="error">{error}</Alert>}
      {list.data && <p>{t('assessment.year', { name: list.data.academicYear.name })}</p>}

      {manage && structure && (
        <>
          <SelectField
            label={t('assessment.filterGroup')}
            value={groupId}
            onChange={(e) => setGroupId(e.target.value)}
            options={[{ value: '', label: t('assessment.allGroups') }, ...groups]}
          />
          <Card title={t('assessment.new')}>
            <SelectField
              label={t('assessment.group')}
              value={form.groupId}
              onChange={(e) => setForm({ ...form, groupId: e.target.value })}
              options={[{ value: '', label: t('common.choose') }, ...groups]}
            />
            <TextField
              label={t('assessment.name')}
              value={form.name}
              maxLength={80}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
            />
            <SelectField
              label={t('assessment.kindLabel')}
              value={form.kind}
              onChange={(e) => setForm({ ...form, kind: e.target.value })}
              options={ASSESSMENT_KINDS.map((k) => ({ value: k, label: kindLabel(k) }))}
            />
            <TextField
              label={t('assessment.startsOn')}
              type="date"
              value={form.startsOn}
              onChange={(e) => setForm({ ...form, startsOn: e.target.value })}
            />
            <TextField
              label={t('assessment.endsOn')}
              type="date"
              value={form.endsOn}
              onChange={(e) => setForm({ ...form, endsOn: e.target.value })}
            />
            <TextField
              label={t('assessment.lockOn')}
              hint={t('assessment.lockHint')}
              type="date"
              value={form.lockOn}
              onChange={(e) => setForm({ ...form, lockOn: e.target.value })}
            />
            <Button
              disabled={busy || !form.groupId || !form.name.trim() || !form.startsOn}
              onClick={() => void create()}
            >
              {t('assessment.create')}
            </Button>
          </Card>
        </>
      )}

      {list.data && !list.data.assessments.length && <p>{t('assessment.none')}</p>}
      {list.data?.assessments.map((a) => {
        const p = papers[a.id] ?? emptyPaper;
        return (
          <Card key={a.id} title={`${a.name} · ${a.groupName}`}>
            <p>
              {kindLabel(a.kind)} · {dateText(a.startsOn)}
              {a.endsOn && ` – ${dateText(a.endsOn)}`}
              {a.lockOn &&
                ` · ${a.locked ? t('assessment.lockedOn', { date: dateText(a.lockOn) }) : t('assessment.locksOn', { date: dateText(a.lockOn) })}`}
            </p>
            {a.components.length ? (
              <table className="eds-table">
                <caption className="eds-sr-only">
                  {t('assessment.papersOf', { name: a.name })}
                </caption>
                <thead>
                  <tr>
                    <th scope="col">{t('assessment.subject')}</th>
                    <th scope="col">{t('assessment.paper')}</th>
                    <th scope="col">{t('assessment.maxMarks')}</th>
                    <th scope="col">{t('assessment.date')}</th>
                    <th scope="col">{t('assessment.time')}</th>
                    {a.canManage && <th scope="col">{t('common.actions')}</th>}
                  </tr>
                </thead>
                <tbody>
                  {a.components.map((c) => (
                    <tr key={c.id}>
                      <td>{c.subjectName}</td>
                      <td>{c.name}</td>
                      <td>{num(c.maxMarks)}</td>
                      <td>{c.examDate ? dateText(c.examDate) : '—'}</td>
                      <td>{c.startsAt ? `${c.startsAt}–${c.endsAt ?? ''}` : '—'}</td>
                      {a.canManage && (
                        <td>
                          <Button
                            variant="secondary"
                            disabled={busy}
                            onClick={() =>
                              void run(
                                () =>
                                  regionApi(tenant, `/v1/assessment-components/${c.id}`, {
                                    method: 'DELETE',
                                  }),
                                t('assessment.paperRemoved'),
                                list.reload,
                              )
                            }
                          >
                            {t('common.remove')}
                            <span className="eds-sr-only">
                              {' '}
                              {c.subjectName} {c.name}
                            </span>
                          </Button>
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <p>{t('assessment.noPapers')}</p>
            )}
            <p style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
              {marksStaff && (
                <Link href={`/marks?assessmentId=${a.id}`}>
                  {t('assessment.sheets')}
                  <span className="eds-sr-only"> {a.name}</span>
                </Link>
              )}
            </p>
            {a.canManage && structure && (
              <fieldset style={{ border: '1px solid var(--eds-color-border)', padding: 12 }}>
                <legend style={{ fontWeight: 600 }}>{t('assessment.addPaper')}</legend>
                <SelectField
                  label={t('assessment.subject')}
                  value={p.subjectId}
                  onChange={(e) => setPaper(a.id, { subjectId: e.target.value })}
                  options={[{ value: '', label: t('common.choose') }, ...subjects]}
                />
                <TextField
                  label={t('assessment.paper')}
                  hint={t('assessment.paperHint')}
                  value={p.name}
                  maxLength={60}
                  onChange={(e) => setPaper(a.id, { name: e.target.value })}
                />
                <TextField
                  label={t('assessment.maxMarks')}
                  type="number"
                  min={1}
                  step="0.5"
                  value={p.maxMarks}
                  onChange={(e) => setPaper(a.id, { maxMarks: e.target.value })}
                />
                <TextField
                  label={t('assessment.date')}
                  type="date"
                  value={p.examDate}
                  onChange={(e) => setPaper(a.id, { examDate: e.target.value })}
                />
                <TextField
                  label={t('assessment.startsAt')}
                  type="time"
                  value={p.startsAt}
                  onChange={(e) => setPaper(a.id, { startsAt: e.target.value })}
                />
                <TextField
                  label={t('assessment.endsAt')}
                  type="time"
                  value={p.endsAt}
                  onChange={(e) => setPaper(a.id, { endsAt: e.target.value })}
                />
                <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                  <Button
                    disabled={busy || !p.subjectId || !Number(p.maxMarks)}
                    onClick={() => void addPaper(a)}
                  >
                    {t('assessment.addPaper')}
                  </Button>
                  <Button
                    variant="danger"
                    disabled={busy}
                    onClick={() =>
                      void run(
                        () => regionApi(tenant, `/v1/assessments/${a.id}`, { method: 'DELETE' }),
                        t('assessment.deleted'),
                        list.reload,
                      )
                    }
                  >
                    {t('assessment.delete')}
                    <span className="eds-sr-only"> {a.name}</span>
                  </Button>
                </div>
              </fieldset>
            )}
          </Card>
        );
      })}
    </PageShell>
  );
}

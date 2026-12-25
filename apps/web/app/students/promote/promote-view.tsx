'use client';

import Link from 'next/link';
import { type FormEvent, use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, PageShell, SelectField } from '@edusaas/ui';
import { groupOptions, useAction, useResource, useStructure } from '../../../lib/org';
import { regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';

type Outcome = 'promoted' | 'repeated' | 'left' | 'graduated';
const OUTCOMES: Outcome[] = ['promoted', 'repeated', 'left', 'graduated'];

/**
 * Year-end promotion (ADR 0007 §4): pick a group, choose each student's outcome,
 * and move everyone into the new year in one step.
 */
export function PromoteView() {
  use(browser('Promotion belongs to the organisation open in this tab.'));
  const { tenant, info, can, error: tenantError } = useTenant();
  const allowed = !!info && can('students.manage') && can('org.structure.view');
  const { structure } = useStructure(tenant, allowed);
  const years = structure?.academicYears ?? [];
  const current = years.find((y) => y.isCurrent);
  const [fromYear, setFromYear] = useState('');
  const [toYear, setToYear] = useState('');
  const [groupId, setGroupId] = useState('');
  const [toGroupId, setToGroupId] = useState('');
  const [outcomes, setOutcomes] = useState<Record<string, Outcome>>({});
  const list = useResource<{ students: { id: string; fullName: string; rollNo: string | null }[] }>(
    tenant,
    allowed && groupId ? `/v1/students?groupId=${groupId}&limit=200` : null,
  );
  const { error, busy, run } = useAction();
  const [summary, setSummary] = useState<string | null>(null);

  if (!tenant) return null;
  const words = info?.tenant.terminology;
  const from = fromYear || current?.id || '';
  const later = years.filter((y) => y.id !== from && !y.closed);
  const to =
    toYear ||
    later.find((y) => y.startsOn > (years.find((x) => x.id === from)?.endsOn ?? ''))?.id ||
    '';
  const groups = groupOptions(structure);
  const students = list.data?.students ?? [];
  const outcome = (id: string) => outcomes[id] ?? 'promoted';
  const needsTarget = students.some((s) => outcome(s.id) === 'promoted');

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const counts = OUTCOMES.map(
      (o) => `${t(`promote.outcome.${o}`)}: ${students.filter((s) => outcome(s.id) === o).length}`,
    ).join(', ');
    if (!window.confirm(t('promote.confirm', { counts }))) return;
    void run(
      () =>
        regionApi<Record<Outcome, number>>(tenant, '/v1/students/promote', {
          method: 'POST',
          body: {
            fromAcademicYearId: from,
            toAcademicYearId: to,
            toGroupId: toGroupId || undefined,
            students: students.map((s) => ({ studentId: s.id, outcome: outcome(s.id) })),
          },
        }),
      undefined,
      () => {
        setOutcomes({});
        return list.reload();
      },
    ).then((r) => setSummary(r ? t('promote.done', { ...r }) : null));
  };

  return (
    <PageShell title={t('promote.title')}>
      <p>
        <Link href="/students">{t('student.back', { word: words?.student.plural ?? '' })}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('promote.title')}</h1>
      <p>{t('promote.intro')}</p>
      {tenantError && <Alert tone="error">{tenantError}</Alert>}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      {structure && years.length < 2 && (
        <Alert tone="warning">
          {t('promote.needYears', { word: words?.academicYear.plural ?? '' })}
        </Alert>
      )}
      {structure && years.length >= 2 && (
        <form onSubmit={submit}>
          <div
            style={{
              display: 'grid',
              gap: 12,
              gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
            }}
          >
            <SelectField
              label={t('promote.from', { word: words?.academicYear.singular ?? '' })}
              value={from}
              options={years.map((y) => ({ value: y.id, label: y.name }))}
              onChange={(e) => setFromYear(e.target.value)}
            />
            <SelectField
              label={t('promote.to', { word: words?.academicYear.singular ?? '' })}
              value={to}
              options={[
                { value: '', label: t('common.choose') },
                ...later.map((y) => ({ value: y.id, label: y.name })),
              ]}
              onChange={(e) => setToYear(e.target.value)}
            />
            <SelectField
              label={t('promote.group')}
              value={groupId}
              options={[{ value: '', label: t('common.choose') }, ...groups]}
              onChange={(e) => {
                setGroupId(e.target.value);
                setOutcomes({});
              }}
            />
            <SelectField
              label={t('promote.toGroup')}
              hint={t('promote.toGroupHint')}
              value={toGroupId}
              options={[{ value: '', label: t('common.choose') }, ...groups]}
              onChange={(e) => setToGroupId(e.target.value)}
            />
          </div>
          {list.error && <Alert tone="error">{list.error}</Alert>}
          {groupId &&
            list.data &&
            (students.length ? (
              <table className="eds-table">
                <caption className="eds-sr-only">{t('promote.caption')}</caption>
                <thead>
                  <tr>
                    <th scope="col">{t('students.name')}</th>
                    <th scope="col">{t('students.rollNo')}</th>
                    <th scope="col">{t('promote.outcome')}</th>
                  </tr>
                </thead>
                <tbody>
                  {students.map((s) => (
                    <tr key={s.id}>
                      <th scope="row" style={{ fontWeight: 400 }}>
                        {s.fullName}
                      </th>
                      <td>{s.rollNo ?? '—'}</td>
                      <td>
                        <label className="eds-sr-only" htmlFor={`o-${s.id}`}>
                          {t('promote.outcomeFor', { name: s.fullName })}
                        </label>
                        <select
                          id={`o-${s.id}`}
                          value={outcome(s.id)}
                          onChange={(e) =>
                            setOutcomes({ ...outcomes, [s.id]: e.target.value as Outcome })
                          }
                          style={{ font: 'inherit', minHeight: 44 }}
                        >
                          {OUTCOMES.map((o) => (
                            <option key={o} value={o}>
                              {t(`promote.outcome.${o}`)}
                            </option>
                          ))}
                        </select>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <p>{t('promote.empty')}</p>
            ))}
          <div role="status" aria-live="polite">
            {summary && <Alert tone="success">{summary}</Alert>}
          </div>
          {error && <Alert tone="error">{error}</Alert>}
          <Button
            type="submit"
            disabled={busy || !students.length || !to || (needsTarget && !toGroupId)}
            style={{ marginTop: 16 }}
          >
            {t('promote.submit', { n: students.length })}
          </Button>
        </form>
      )}
    </PageShell>
  );
}

'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { use } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Card, PageShell } from '@edusaas/ui';
import { num, outcomeLabel } from '../../../lib/assessment';
import { useResource } from '../../../lib/org';
import { useTenant } from '../../../lib/use-tenant';

interface Stats {
  average: number | null;
  highest: number | null;
  lowest: number | null;
}

interface Analytics {
  revision: number;
  metric: 'percentage' | 'gpa';
  students: number;
  outcomes: { pass: number; fail: number; incomplete: number };
  overall: Stats & { grades: { grade: string; count: number }[] };
  subjects: (Stats & {
    subjectId: string;
    subjectName: string | null;
    graded: number;
    passRate: number | null;
    grades: { grade: string; count: number }[];
  })[];
  sections: (Stats & {
    groupId: string;
    groupName: string;
    students: number;
    passRate: number | null;
  })[];
}

/** Class and subject analytics for a computed result set (ADR 0009 §8), as tables. */
export function AnalyticsView() {
  use(browser('Results belong to the organisation open in this tab.'));
  const id = useSearchParams().get('id');
  const { tenant, info, can, error: tenantError } = useTenant();
  const allowed = !!info && can('analytics.view') && !!id;
  const data = useResource<Analytics>(tenant, allowed ? `/v1/results/sets/${id}/analytics` : null);
  if (!tenant) return null;
  const a = data.data;
  const pct = (n: number | null) => (n === null ? '—' : `${num(n, 1)}%`);
  const m = (n: number | null) => (a?.metric === 'gpa' ? num(n) : pct(n));

  return (
    <PageShell title={t('analytics.title')}>
      <p>
        <Link href={`/results/set?id=${id ?? ''}`}>{t('results.set')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('analytics.title')}</h1>
      {(tenantError || data.error) && <Alert tone="error">{tenantError ?? data.error}</Alert>}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      {a && (
        <>
          <Card title={t('analytics.overall')}>
            <p>
              {t('analytics.students', { n: a.students })} ·{' '}
              {(['pass', 'fail', 'incomplete'] as const)
                .map((o) => `${outcomeLabel(o)}: ${a.outcomes[o]}`)
                .join(' · ')}
            </p>
            <p>
              {t('analytics.average')}: {m(a.overall.average)} · {t('analytics.highest')}:{' '}
              {m(a.overall.highest)} · {t('analytics.lowest')}: {m(a.overall.lowest)}
            </p>
            {a.overall.grades.length > 0 && (
              <table className="eds-table">
                <caption>{t('analytics.gradeSpread')}</caption>
                <thead>
                  <tr>
                    {a.overall.grades.map((g) => (
                      <th key={g.grade} scope="col">
                        {g.grade}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    {a.overall.grades.map((g) => (
                      <td key={g.grade}>{g.count}</td>
                    ))}
                  </tr>
                </tbody>
              </table>
            )}
          </Card>

          <Card title={t('analytics.bySubject')}>
            <table className="eds-table">
              <caption className="eds-sr-only">{t('analytics.bySubject')}</caption>
              <thead>
                <tr>
                  <th scope="col">{t('assessment.subject')}</th>
                  <th scope="col">{t('analytics.average')}</th>
                  <th scope="col">{t('analytics.highest')}</th>
                  <th scope="col">{t('analytics.lowest')}</th>
                  <th scope="col">{t('analytics.passRate')}</th>
                  <th scope="col">{t('analytics.grades')}</th>
                </tr>
              </thead>
              <tbody>
                {a.subjects.map((s) => (
                  <tr key={s.subjectId}>
                    <th scope="row" style={{ textAlign: 'left' }}>
                      {s.subjectName ?? '—'}
                    </th>
                    <td>{pct(s.average)}</td>
                    <td>{pct(s.highest)}</td>
                    <td>{pct(s.lowest)}</td>
                    <td>{pct(s.passRate)}</td>
                    <td>
                      {s.grades
                        .filter((g) => g.count > 0)
                        .map((g) => `${g.grade}: ${g.count}`)
                        .join(', ')}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>

          <Card title={t('analytics.bySection')}>
            <table className="eds-table">
              <caption className="eds-sr-only">{t('analytics.bySection')}</caption>
              <thead>
                <tr>
                  <th scope="col">{t('assessment.group')}</th>
                  <th scope="col">{t('analytics.studentsLabel')}</th>
                  <th scope="col">{t('analytics.average')}</th>
                  <th scope="col">{t('analytics.highest')}</th>
                  <th scope="col">{t('analytics.lowest')}</th>
                  <th scope="col">{t('analytics.passRate')}</th>
                </tr>
              </thead>
              <tbody>
                {a.sections.map((s) => (
                  <tr key={s.groupId}>
                    <th scope="row" style={{ textAlign: 'left' }}>
                      {s.groupName}
                    </th>
                    <td>{s.students}</td>
                    <td>{m(s.average)}</td>
                    <td>{m(s.highest)}</td>
                    <td>{m(s.lowest)}</td>
                    <td>{pct(s.passRate)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
        </>
      )}
    </PageShell>
  );
}

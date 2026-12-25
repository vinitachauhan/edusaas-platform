'use client';

import { t } from '@edusaas/i18n';
import { Alert } from '@edusaas/ui';
import {
  dateTime,
  num,
  outcomeLabel,
  type Attendance,
  type SubjectResult,
} from '../lib/assessment';

/** One published result as `/v1/results/mine` and `/v1/students/:id/results` return it. */
export interface PublishedResult {
  resultSetId: string;
  name: string;
  academicYear: string;
  publishedAt: string | null;
  studentId: string;
  studentName: string;
  withheld: boolean;
  holdReason?: string | null;
  reportCard?: boolean;
  result: {
    percentage: number | null;
    grade: string | null;
    gpa: number | null;
    cgpa: number | null;
    outcome: string;
    rank: number | null;
    percentile: number | null;
    attendance: Attendance | null;
    remark: string | null;
    basis: 'percentage' | 'standards';
    aggregate: 'percentage' | 'gpa' | 'credit_gpa' | 'none';
    assessments: { id: string; name: string; weight: number }[];
    subjects: SubjectResult[];
  } | null;
}

/** Subject table and overall line of one published result. */
export function ResultCard({ result: p }: { result: PublishedResult }) {
  const r = p.result;
  if (!r) return null;
  const gpa = r.aggregate === 'gpa' || r.aggregate === 'credit_gpa';
  return (
    <>
      <p>
        {p.academicYear} · {t('results.publishedOn', { at: dateTime(p.publishedAt) })}
      </p>
      {p.withheld && <Alert tone="warning">{t('results.withheldStaff')}</Alert>}
      <table className="eds-table">
        <caption className="eds-sr-only">
          {t('results.subjectsOf', { name: p.studentName, set: p.name })}
        </caption>
        <thead>
          <tr>
            <th scope="col">{t('assessment.subject')}</th>
            {r.assessments.map((a) => (
              <th key={a.id} scope="col">
                {a.name}
              </th>
            ))}
            {r.basis === 'percentage' && <th scope="col">{t('results.percent')}</th>}
            <th scope="col">{t('results.grade')}</th>
          </tr>
        </thead>
        <tbody>
          {r.subjects.map((s) => (
            <tr key={s.subjectId}>
              <th scope="row" style={{ textAlign: 'left' }}>
                {s.subjectName ?? '—'}
              </th>
              {r.assessments.map((a) => {
                const x = s.assessments.find((y) => y.assessmentId === a.id);
                return (
                  <td key={a.id}>
                    {!x
                      ? '—'
                      : x.absent
                        ? t('marks.mark.absent')
                        : `${num(x.score)} / ${num(x.max)}`}
                  </td>
                );
              })}
              {r.basis === 'percentage' && (
                <td>
                  {s.status === 'graded'
                    ? `${num(s.percent)}%`
                    : s.status === 'exempt'
                      ? t('marks.mark.exempt')
                      : t('results.missing')}
                </td>
              )}
              <td>{s.grade ?? '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p>
        <strong>{t('results.overall')}:</strong>{' '}
        {[
          r.percentage !== null && !gpa ? `${num(r.percentage)}%` : null,
          r.gpa !== null ? t('results.gpaIs', { n: num(r.gpa) }) : null,
          r.cgpa !== null ? t('results.cgpaIs', { n: num(r.cgpa) }) : null,
          r.grade,
          outcomeLabel(r.outcome),
          r.rank !== null ? t('results.rankIs', { n: r.rank }) : null,
          r.percentile !== null ? t('results.percentileIs', { n: num(r.percentile, 1) }) : null,
        ]
          .filter(Boolean)
          .join(' · ')}
      </p>
      {r.attendance && r.attendance.total > 0 && (
        <p>
          {t('results.attendanceIs', {
            present: r.attendance.present,
            total: r.attendance.total,
            pct: num(r.attendance.percent, 1),
          })}
        </p>
      )}
      {r.remark && (
        <p>
          <strong>{t('results.remark')}:</strong> {r.remark}
        </p>
      )}
    </>
  );
}

'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { use } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, PageShell } from '@edusaas/ui';
import { type SheetStatus, sheetLabel } from '../../lib/assessment';
import { useResource } from '../../lib/org';
import { useTenant } from '../../lib/use-tenant';

interface SheetRow {
  assessmentId: string;
  assessmentName: string;
  componentId: string;
  componentName: string;
  subjectName: string;
  maxMarks: number;
  groupId: string;
  groupName: string;
  status: SheetStatus;
  locked: boolean;
  returnedNote: string | null;
  entered: number;
  students: number;
  canEnter: boolean;
  canModerate: boolean;
  canApprove: boolean;
  canEditAfterLock: boolean;
}

/** The mark sheets the person can work on: entry, moderation, approval (ADR 0009 §2). */
export function SheetsView() {
  use(browser('Mark sheets belong to the organisation open in this tab.'));
  const assessmentId = useSearchParams().get('assessmentId');
  const { tenant, info, can, error: tenantError } = useTenant();
  const allowed = !!info && can('assessments.view');
  const data = useResource<{ sheets: SheetRow[] }>(
    tenant,
    allowed ? `/v1/marks/sheets${assessmentId ? `?assessmentId=${assessmentId}` : ''}` : null,
  );
  if (!tenant) return null;

  const todo = (s: SheetRow) =>
    s.canEnter
      ? t('marks.todo.enter')
      : s.canModerate
        ? t('marks.todo.moderate')
        : s.canApprove
          ? t('marks.todo.approve')
          : '';

  return (
    <PageShell title={t('marks.title')}>
      <p>
        <Link href="/assessments">{t('assessment.title')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('marks.title')}</h1>
      <p>{t('marks.intro')}</p>
      {(tenantError || data.error) && <Alert tone="error">{tenantError ?? data.error}</Alert>}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      {data.data && !data.data.sheets.length && <p>{t('marks.none')}</p>}
      {!!data.data?.sheets.length && (
        <table className="eds-table">
          <caption className="eds-sr-only">{t('marks.title')}</caption>
          <thead>
            <tr>
              <th scope="col">{t('marks.assessment')}</th>
              <th scope="col">{t('assessment.subject')}</th>
              <th scope="col">{t('assessment.group')}</th>
              <th scope="col">{t('marks.entered')}</th>
              <th scope="col">{t('marks.statusLabel')}</th>
              <th scope="col">{t('marks.next')}</th>
            </tr>
          </thead>
          <tbody>
            {data.data.sheets.map((s) => (
              <tr key={`${s.componentId}:${s.groupId}`}>
                <td>{s.assessmentName}</td>
                <td>
                  <Link href={`/marks/sheet?componentId=${s.componentId}&groupId=${s.groupId}`}>
                    {s.subjectName} · {s.componentName}
                    <span className="eds-sr-only">
                      {' '}
                      {s.assessmentName} {s.groupName}
                    </span>
                  </Link>
                </td>
                <td>{s.groupName}</td>
                <td>
                  {s.entered} / {s.students}
                </td>
                <td>
                  {sheetLabel(s.status)}
                  {s.locked && ` · ${t('marks.locked')}`}
                  {s.returnedNote && (
                    <>
                      <br />
                      <small>{t('marks.returned', { note: s.returnedNote })}</small>
                    </>
                  )}
                </td>
                <td>{todo(s)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </PageShell>
  );
}

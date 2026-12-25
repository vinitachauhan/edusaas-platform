'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell } from '@edusaas/ui';
import { dateTime, num, type OnlineTestDetail } from '../../../lib/assessment';
import { useAction, useResource } from '../../../lib/org';
import { regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';

interface AttemptRow {
  studentId: string;
  name: string;
  rollNo: string | null;
  groupName: string;
  state: 'not_started' | 'in_progress' | 'submitted';
  startedAt: string | null;
  submittedAt: string | null;
  score: number | null;
  maxScore: number | null;
}

/** Who took a test and their auto-graded scores; copy them into mark entry (ADR 0009 §7). */
export function AttemptsView() {
  use(browser('Online tests belong to the organisation open in this tab.'));
  const id = useSearchParams().get('id');
  const { tenant, info, can, error: tenantError } = useTenant();
  const allowed = !!info && can('online_tests.manage') && !!id;
  const test = useResource<OnlineTestDetail>(tenant, allowed ? `/v1/online-tests/${id}` : null);
  const rows = useResource<{ students: AttemptRow[] }>(
    tenant,
    allowed ? `/v1/online-tests/${id}/attempts` : null,
  );
  const { error, busy, run } = useAction();
  const [copied, setCopied] = useState<string | null>(null);
  if (!tenant) return null;
  const x = test.data;
  const done = rows.data?.students.filter((s) => s.state === 'submitted').length ?? 0;

  return (
    <PageShell title={x?.title ?? t('tests.attempts')}>
      <p>
        <Link href="/online-tests">{t('tests.title')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{x ? `${x.title} · ${x.groupName}` : t('tests.attempts')}</h1>
      {(tenantError || test.error || rows.error) && (
        <Alert tone="error">{tenantError ?? test.error ?? rows.error}</Alert>
      )}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div role="status" aria-live="polite">
        {copied && <Alert tone="success">{copied}</Alert>}
      </div>
      {error && <Alert tone="error">{error}</Alert>}
      {x && (
        <Card title={t('tests.summary')}>
          <p>
            {x.subjectName} · {dateTime(x.opensAt)} – {dateTime(x.closesAt)} ·{' '}
            {t('tests.minutes', { n: x.durationMinutes })} ·{' '}
            {t('tests.totalMarks', { n: num(x.totalMarks) })}
          </p>
          {rows.data && (
            <p>{t('tests.submittedCount', { n: done, total: rows.data.students.length })}</p>
          )}
          {x.componentId ? (
            <Button
              disabled={busy || !done}
              onClick={() =>
                void run(
                  () =>
                    regionApi<{ copied: number; changed: number; skipped: number }>(
                      tenant,
                      `/v1/online-tests/${x.id}/copy-to-marks`,
                      {
                        method: 'POST',
                      },
                    ),
                  undefined,
                  async (r) => {
                    setCopied(
                      t('tests.copied', {
                        copied: r.copied,
                        changed: r.changed,
                        skipped: r.skipped,
                      }),
                    );
                    await rows.reload();
                  },
                )
              }
            >
              {t('tests.copyToMarks')}
            </Button>
          ) : (
            <p>{t('tests.noComponentLinked')}</p>
          )}
        </Card>
      )}
      {rows.data && (
        <Card title={t('tests.attempts')}>
          <table className="eds-table">
            <caption className="eds-sr-only">{t('tests.attempts')}</caption>
            <thead>
              <tr>
                <th scope="col">{t('marks.roll')}</th>
                <th scope="col">{t('attendance.student')}</th>
                <th scope="col">{t('tests.statusLabel')}</th>
                <th scope="col">{t('tests.submittedAt')}</th>
                <th scope="col">{t('tests.score')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.data.students.map((s) => (
                <tr key={s.studentId}>
                  <td>{s.rollNo ?? '—'}</td>
                  <th scope="row" style={{ textAlign: 'left', fontWeight: 400 }}>
                    {s.name}
                    <br />
                    <small>{s.groupName}</small>
                  </th>
                  <td>{t(`tests.attempt.${s.state}`)}</td>
                  <td>{dateTime(s.submittedAt)}</td>
                  <td>{s.score === null ? '—' : `${num(s.score)} / ${num(s.maxScore)}`}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
    </PageShell>
  );
}

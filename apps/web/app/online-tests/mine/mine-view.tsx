'use client';

import Link from 'next/link';
import { use } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Card, PageShell } from '@edusaas/ui';
import { dateTime, num } from '../../../lib/assessment';
import { useResource } from '../../../lib/org';
import { useTenant } from '../../../lib/use-tenant';

interface MyTest {
  id: string;
  title: string;
  subjectName: string;
  groupName: string;
  opensAt: string;
  closesAt: string;
  durationMinutes: number;
  state: 'upcoming' | 'open' | 'missed' | 'in_progress' | 'submitted';
  score: number | null;
  maxScore: number | null;
  scoreHiddenUntilClose: boolean;
}

/** A student's online tests: upcoming, open, and done (ADR 0009 §7). */
export function MyTestsView() {
  use(browser('Online tests belong to the organisation open in this tab.'));
  const { tenant, info, can, error: tenantError } = useTenant();
  const allowed = !!info && can('online_tests.take');
  const data = useResource<{ tests: MyTest[] }>(tenant, allowed ? '/v1/online-tests/mine' : null);
  if (!tenant) return null;

  return (
    <PageShell title={t('tests.mine')}>
      <p>
        <Link href="/home">{t('app.name')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('tests.mine')}</h1>
      {(tenantError || data.error) && <Alert tone="error">{tenantError ?? data.error}</Alert>}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      {data.data && !data.data.tests.length && <p>{t('tests.noneMine')}</p>}
      {data.data?.tests.map((x) => (
        <Card key={x.id} title={x.title}>
          <p>
            {x.subjectName} · {dateTime(x.opensAt)} – {dateTime(x.closesAt)} ·{' '}
            {t('tests.minutes', { n: x.durationMinutes })}
          </p>
          <p>
            <strong>{t(`tests.mineState.${x.state}`)}</strong>
            {x.score !== null &&
              ` · ${t('tests.yourScore', { score: num(x.score), max: num(x.maxScore) })}`}
            {x.scoreHiddenUntilClose && ` · ${t('tests.scoreAfterClose')}`}
          </p>
          {(x.state === 'open' || x.state === 'in_progress') && (
            <Link href={`/online-tests/take?id=${x.id}`}>
              {x.state === 'open' ? t('tests.start') : t('tests.continue')}
              <span className="eds-sr-only"> {x.title}</span>
            </Link>
          )}
          {x.state === 'submitted' && (
            <Link href={`/online-tests/take?id=${x.id}`}>
              {t('tests.review')}
              <span className="eds-sr-only"> {x.title}</span>
            </Link>
          )}
        </Card>
      ))}
    </PageShell>
  );
}

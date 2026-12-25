'use client';

import Link from 'next/link';
import { use } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell } from '@edusaas/ui';
import { ResultCard, type PublishedResult } from '../../../components/result-card';
import { useAction, useResource } from '../../../lib/org';
import { regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';

/** Published results for the student and the children a parent looks after (ADR 0009 §5). */
export function MyResultsView() {
  use(browser('Results belong to the organisation open in this tab.'));
  const { tenant, info, can, error: tenantError } = useTenant();
  const allowed = !!info && can('results.view');
  const data = useResource<{ results: PublishedResult[] }>(
    tenant,
    allowed ? '/v1/results/mine' : null,
  );
  const { error, busy, run } = useAction();
  if (!tenant) return null;
  const download = (r: PublishedResult) =>
    run(async () => {
      const c = await regionApi<{ url: string }>(
        tenant,
        `/v1/results/sets/${r.resultSetId}/report-cards/${r.studentId}`,
      );
      window.location.assign(c.url);
    });

  return (
    <PageShell title={t('results.mine')}>
      <p>
        <Link href="/home">{t('app.name')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('results.mine')}</h1>
      {(tenantError || data.error) && <Alert tone="error">{tenantError ?? data.error}</Alert>}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      {error && <Alert tone="error">{error}</Alert>}
      {data.data && !data.data.results.length && <p>{t('results.noneMine')}</p>}
      {data.data?.results.map((r) => (
        <Card key={`${r.resultSetId}:${r.studentId}`} title={`${r.name} · ${r.studentName}`}>
          {r.result ? (
            <>
              <ResultCard result={r} />
              {r.reportCard && (
                <Button variant="secondary" disabled={busy} onClick={() => void download(r)}>
                  {t('results.downloadCard')}
                  <span className="eds-sr-only">
                    {' '}
                    {r.name} {r.studentName}
                  </span>
                </Button>
              )}
            </>
          ) : (
            <Alert tone="warning">{t('results.withheldMine')}</Alert>
          )}
        </Card>
      ))}
    </PageShell>
  );
}

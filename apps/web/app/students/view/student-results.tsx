'use client';

import { t } from '@edusaas/i18n';
import { Alert, Card } from '@edusaas/ui';
import { type PublishedResult, ResultCard } from '../../../components/result-card';
import { useResource } from '../../../lib/org';
import type { CurrentTenant } from '../../../lib/tenant';

/** Published results on the student's profile, newest first (ADR 0009 §5). */
export function StudentResults({
  tenant,
  studentId,
}: {
  tenant: CurrentTenant;
  studentId: string;
}) {
  const r = useResource<{ results: PublishedResult[] }>(
    tenant,
    `/v1/students/${studentId}/results`,
  );
  return (
    <Card title={t('results.profileTitle')}>
      {r.error && <Alert tone="error">{r.error}</Alert>}
      {r.data && !r.data.results.length && <p>{t('results.noneYet')}</p>}
      {r.data?.results.map((x) => (
        <section key={x.resultSetId} aria-label={x.name} style={{ marginBottom: 24 }}>
          <h3 style={{ fontSize: 18 }}>{x.name}</h3>
          {x.result ? (
            <ResultCard result={x} />
          ) : (
            <Alert tone="warning">{t('results.withheldMine')}</Alert>
          )}
        </section>
      ))}
    </Card>
  );
}

'use client';

import Link from 'next/link';
import { use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextField } from '@edusaas/ui';
import { type Assessment, dateTime, type GradingRules, kindLabel } from '../../lib/assessment';
import { groupOptions, useAction, useResource, useStructure } from '../../lib/org';
import { regionApi } from '../../lib/tenant';
import { useTenant } from '../../lib/use-tenant';

interface SetRow {
  id: string;
  name: string;
  groupName: string;
  schemeName: string;
  schemeVersion: number;
  status: string;
  revision: number;
  publishedRevision: number | null;
  stale: boolean;
  computedAt: string | null;
  publishedAt: string | null;
}

interface Scheme {
  id: string;
  name: string;
  archived: boolean;
  latest: { id: string; version: number; rules: GradingRules };
}

/** Result sets of the year, and a new one from weighted assessments (ADR 0009 §4). */
export function SetsView() {
  use(browser('Results belong to the organisation open in this tab.'));
  const { tenant, info, can, error: tenantError } = useTenant();
  const allowed = !!info && can('results.view');
  const create = can('results.compute');
  const sets = useResource<{ academicYear: { name: string }; sets: SetRow[] }>(
    tenant,
    allowed ? '/v1/results/sets' : null,
  );
  const { structure } = useStructure(tenant, allowed && create);
  const schemes = useResource<{ schemes: Scheme[] }>(
    tenant,
    allowed && create ? '/v1/grading/schemes' : null,
  );
  const [form, setForm] = useState({
    groupId: '',
    name: '',
    schemeVersionId: '',
    rankScope: 'none',
    showPercentile: false,
  });
  const [weights, setWeights] = useState<Record<string, string>>({});
  const assessments = useResource<{ assessments: Assessment[] }>(
    tenant,
    create && form.groupId ? `/v1/assessments?groupId=${form.groupId}` : null,
  );
  const { notice, error, busy, run } = useAction();
  if (!tenant) return null;

  const chosen = Object.entries(weights).filter(([, w]) => Number(w) > 0);
  const submit = () =>
    run(
      () =>
        regionApi<{ id: string }>(tenant, '/v1/results/sets', {
          method: 'POST',
          body: {
            groupId: form.groupId,
            name: form.name,
            schemeVersionId: form.schemeVersionId,
            rankScope: form.rankScope,
            showPercentile: form.showPercentile,
            assessments: chosen.map(([assessmentId, w]) => ({ assessmentId, weight: Number(w) })),
          },
        }),
      t('results.created'),
      (r) => {
        window.location.assign(`/results/set?id=${r.id}`);
      },
    );

  return (
    <PageShell title={t('results.title')}>
      <p style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
        <Link href="/assessments">{t('assessment.title')}</Link>
        <Link href="/grading">{t('grading.title')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('results.title')}</h1>
      <p>{t('results.intro')}</p>
      {(tenantError || sets.error) && <Alert tone="error">{tenantError ?? sets.error}</Alert>}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div role="status" aria-live="polite">
        {notice && <Alert tone="success">{notice}</Alert>}
      </div>
      {error && <Alert tone="error">{error}</Alert>}

      {sets.data && !sets.data.sets.length && <p>{t('results.none')}</p>}
      {!!sets.data?.sets.length && (
        <table className="eds-table">
          <caption className="eds-sr-only">{t('results.title')}</caption>
          <thead>
            <tr>
              <th scope="col">{t('results.name')}</th>
              <th scope="col">{t('assessment.group')}</th>
              <th scope="col">{t('results.scheme')}</th>
              <th scope="col">{t('results.statusLabel')}</th>
              <th scope="col">{t('results.publishedAt')}</th>
            </tr>
          </thead>
          <tbody>
            {sets.data.sets.map((s) => (
              <tr key={s.id}>
                <td>
                  <Link href={`/results/set?id=${s.id}`}>{s.name}</Link>
                </td>
                <td>{s.groupName}</td>
                <td>
                  {s.schemeName} v{s.schemeVersion}
                </td>
                <td>
                  {t(`results.status.${s.status as 'draft'}`)}
                  {s.stale && ` · ${t('results.stale')}`}
                </td>
                <td>{dateTime(s.publishedAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {create && structure && schemes.data && (
        <Card title={t('results.new')}>
          {!schemes.data.schemes.length && (
            <Alert tone="warning">
              {t('results.needScheme')} <Link href="/grading">{t('grading.title')}</Link>
            </Alert>
          )}
          <SelectField
            label={t('results.class')}
            value={form.groupId}
            onChange={(e) => {
              setForm({ ...form, groupId: e.target.value });
              setWeights({});
            }}
            options={[{ value: '', label: t('common.choose') }, ...groupOptions(structure)]}
          />
          <TextField
            label={t('results.name')}
            value={form.name}
            maxLength={80}
            onChange={(e) => setForm({ ...form, name: e.target.value })}
          />
          <SelectField
            label={t('results.scheme')}
            value={form.schemeVersionId}
            onChange={(e) => setForm({ ...form, schemeVersionId: e.target.value })}
            options={[
              { value: '', label: t('common.choose') },
              ...schemes.data.schemes
                .filter((s) => !s.archived)
                .map((s) => ({ value: s.latest.id, label: `${s.name} v${s.latest.version}` })),
            ]}
          />
          {assessments.data && (
            <fieldset
              style={{ border: '1px solid var(--eds-color-border)', padding: 12, marginBottom: 16 }}
            >
              <legend style={{ fontWeight: 600 }}>{t('results.weights')}</legend>
              <p style={{ marginTop: 0, color: 'var(--eds-color-text-muted)' }}>
                {t('results.weightsHint')}
              </p>
              {!assessments.data.assessments.length && <p>{t('assessment.none')}</p>}
              {assessments.data.assessments.map((a) => (
                <TextField
                  key={a.id}
                  label={`${a.name} (${kindLabel(a.kind)}, ${a.groupName})`}
                  type="number"
                  min={0}
                  max={1000}
                  value={weights[a.id] ?? ''}
                  onChange={(e) => setWeights({ ...weights, [a.id]: e.target.value })}
                />
              ))}
            </fieldset>
          )}
          <SelectField
            label={t('results.rankScope')}
            value={form.rankScope}
            onChange={(e) => setForm({ ...form, rankScope: e.target.value })}
            options={(['none', 'section', 'class'] as const).map((r) => ({
              value: r,
              label: t(`results.rank.${r}`),
            }))}
          />
          <label style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 16 }}>
            <input
              type="checkbox"
              checked={form.showPercentile}
              onChange={(e) => setForm({ ...form, showPercentile: e.target.checked })}
              style={{ width: 22, height: 22 }}
            />
            {t('results.percentile')}
          </label>
          <Button
            disabled={
              busy || !form.groupId || !form.name.trim() || !form.schemeVersionId || !chosen.length
            }
            onClick={() => void submit()}
          >
            {t('results.create')}
          </Button>
        </Card>
      )}
    </PageShell>
  );
}

'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { use, useEffect, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField } from '@edusaas/ui';
import { dateTime, num, outcomeLabel, type SubjectResult } from '../../../lib/assessment';
import { useAction, useResource } from '../../../lib/org';
import { regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';

interface SetDetail {
  id: string;
  name: string;
  groupName: string;
  status: 'draft' | 'computing' | 'computed' | 'publishing' | 'published';
  revision: number;
  publishedRevision: number | null;
  stale: boolean;
  computedAt: string | null;
  publishedAt: string | null;
  rankScope: string;
  scheme: {
    name: string;
    versionId: string;
    version: number;
    latestVersionId: string;
    latestVersion: number;
  };
  assessments: { id: string; name: string; weight: number }[];
  job: { kind: string; status: string; error: string | null } | null;
  outcomes: Record<string, number>;
  sections: {
    groupId: string;
    groupName: string;
    classSigned: { name: string; at: string } | null;
    canSign: boolean;
  }[];
  principalSigned: { name: string; at: string } | null;
  holds: number;
  holdForFeeDues: boolean;
  blockers: string[];
  can: {
    edit: boolean;
    compute: boolean;
    signPrincipal: boolean;
    publish: boolean;
    hold: boolean;
    analytics: boolean;
  };
}

interface Row {
  studentId: string;
  name: string;
  rollNo: string | null;
  groupName: string;
  percentage: number | null;
  grade: string | null;
  gpa: number | null;
  outcome: string;
  rank: number | null;
  percentile: number | null;
  subjects: SubjectResult[];
  remark: string | null;
  hold: { reason: string; note: string | null } | null;
  canRemark: boolean;
  canHold: boolean;
}

/** One result set: compute, review, remarks, sign-off, holds and publishing (ADR 0009 §4–5). */
export function SetView() {
  use(browser('Results belong to the organisation open in this tab.'));
  const id = useSearchParams().get('id');
  const { tenant, info, can, error: tenantError } = useTenant();
  const allowed = !!info && can('results.view') && !!id;
  const set = useResource<SetDetail>(tenant, allowed ? `/v1/results/sets/${id}` : null);
  const rows = useResource<{
    revision: number;
    subjects: { id: string; name: string }[];
    rows: Row[];
  }>(tenant, allowed ? `/v1/results/sets/${id}/rows` : null);
  const { notice, error, busy, run } = useAction();
  const [remarks, setRemarks] = useState<Record<string, string>>({});
  const [holdReason, setHoldReason] = useState<'fee_dues' | 'other'>('other');
  const running = set.data?.status === 'computing' || set.data?.status === 'publishing';
  const { reload: reloadSet } = set;
  const { reload: reloadRows } = rows;

  // While a background job runs, look again every few seconds.
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => {
      void reloadSet();
      void reloadRows();
    }, 3000);
    return () => clearInterval(timer);
  }, [running, reloadSet, reloadRows]);

  if (!tenant) return null;
  const s = set.data;
  const reload = async () => {
    await set.reload();
    await rows.reload();
  };
  const post = (path: string, body: unknown, done: string, method: 'POST' | 'PATCH' = 'POST') =>
    run(() => regionApi(tenant, `/v1/results/sets/${id}${path}`, { method, body }), done, reload);
  const metric = (r: Row) =>
    r.gpa !== null ? num(r.gpa) : r.percentage !== null ? `${num(r.percentage)}%` : '—';

  return (
    <PageShell title={s?.name ?? t('results.set')}>
      <p>
        <Link href="/results">{t('results.title')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{s ? `${s.name} · ${s.groupName}` : t('results.set')}</h1>
      {(tenantError || set.error) && <Alert tone="error">{tenantError ?? set.error}</Alert>}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div role="status" aria-live="polite">
        {notice && <Alert tone="success">{notice}</Alert>}
        {running && (
          <Alert tone="info">
            {t(s?.status === 'computing' ? 'results.computing' : 'results.publishing')}
          </Alert>
        )}
      </div>
      {error && <Alert tone="error">{error}</Alert>}
      {s && (
        <>
          <Card title={t('results.summary')}>
            <p>
              {t(`results.status.${s.status}`)}
              {s.revision > 0 && ` · ${t('results.revision', { n: s.revision })}`}
              {s.publishedRevision !== null &&
                ` · ${t('results.publishedRevision', { n: s.publishedRevision, at: dateTime(s.publishedAt) })}`}
            </p>
            <p>
              {t('results.schemeIs', { name: s.scheme.name, v: s.scheme.version })}
              {s.scheme.latestVersion !== s.scheme.version &&
                ` · ${t('results.newerScheme', { v: s.scheme.latestVersion })}`}
            </p>
            <p>
              {t('results.weightsAre')}{' '}
              {s.assessments.map((a) => `${a.name} (${num(a.weight)})`).join(' · ')}
            </p>
            {s.revision > 0 && (
              <p>
                {(['pass', 'fail', 'incomplete'] as const)
                  .map((o) => `${outcomeLabel(o)}: ${s.outcomes[o] ?? 0}`)
                  .join(' · ')}
              </p>
            )}
            {s.stale && <Alert tone="warning">{t('results.staleHint')}</Alert>}
            {s.job?.status === 'failed' && (
              <Alert tone="error">{t('results.jobFailed', { error: s.job.error ?? '' })}</Alert>
            )}
            {s.blockers.length > 0 && s.revision > 0 && (
              <>
                <p style={{ marginBottom: 4 }}>{t('results.notReady')}</p>
                <ul>
                  {s.blockers.map((b) => (
                    <li key={b}>{t(`results.blocker.${b as 'stale'}`)}</li>
                  ))}
                </ul>
              </>
            )}
            <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
              {s.can.compute && (
                <Button
                  disabled={busy || running}
                  onClick={() => void post('/compute', {}, t('results.computeStarted'))}
                >
                  {s.revision ? t('results.recompute') : t('results.compute')}
                </Button>
              )}
              {s.can.edit && s.scheme.latestVersion !== s.scheme.version && (
                <Button
                  variant="secondary"
                  disabled={busy}
                  onClick={() =>
                    void post(
                      '',
                      { schemeVersionId: s.scheme.latestVersionId },
                      t('results.schemeMoved'),
                      'PATCH',
                    )
                  }
                >
                  {t('results.useLatest', { v: s.scheme.latestVersion })}
                </Button>
              )}
              {s.can.publish && (
                <Button
                  disabled={busy}
                  onClick={() => void post('/publish', {}, t('results.publishStarted'))}
                >
                  {t('results.publish')}
                </Button>
              )}
              {s.can.analytics && s.revision > 0 && (
                <Link href={`/results/analytics?id=${s.id}`}>{t('analytics.title')}</Link>
              )}
            </div>
          </Card>

          {s.revision > 0 && (
            <Card title={t('results.signoff')}>
              <ul>
                {s.sections.map((sec) => (
                  <li key={sec.groupId} style={{ marginBottom: 8 }}>
                    {sec.groupName}:{' '}
                    {sec.classSigned
                      ? t('results.signedBy', {
                          name: sec.classSigned.name,
                          at: dateTime(sec.classSigned.at),
                        })
                      : t('results.notSigned')}{' '}
                    {sec.canSign && (
                      <Button
                        variant="secondary"
                        disabled={busy}
                        onClick={() =>
                          void post(
                            '/sign',
                            { kind: 'class', groupId: sec.groupId },
                            t('results.signed'),
                          )
                        }
                      >
                        {t('results.signClass')}
                        <span className="eds-sr-only"> {sec.groupName}</span>
                      </Button>
                    )}
                  </li>
                ))}
                <li>
                  {t('results.principal')}:{' '}
                  {s.principalSigned
                    ? t('results.signedBy', {
                        name: s.principalSigned.name,
                        at: dateTime(s.principalSigned.at),
                      })
                    : t('results.notSigned')}{' '}
                  {s.can.signPrincipal && (
                    <Button
                      variant="secondary"
                      disabled={busy}
                      onClick={() => void post('/sign', { kind: 'principal' }, t('results.signed'))}
                    >
                      {t('results.signPrincipal')}
                    </Button>
                  )}
                </li>
              </ul>
            </Card>
          )}

          {rows.data && rows.data.rows.length > 0 && (
            <Card title={t('results.students')}>
              {s.can.hold && (
                <SelectField
                  label={t('results.holdReason')}
                  value={holdReason}
                  onChange={(e) => setHoldReason(e.target.value as 'fee_dues' | 'other')}
                  options={[
                    ...(s.holdForFeeDues
                      ? [{ value: 'fee_dues', label: t('results.hold.fee_dues') }]
                      : []),
                    { value: 'other', label: t('results.hold.other') },
                  ]}
                />
              )}
              {/* Focusable so keyboard users can scroll a wide table. */}
              <div
                role="region"
                aria-label={t('results.students')}
                tabIndex={0}
                style={{ overflowX: 'auto' }}
              >
                <table className="eds-table">
                  <caption className="eds-sr-only">{t('results.students')}</caption>
                  <thead>
                    <tr>
                      <th scope="col">{t('marks.roll')}</th>
                      <th scope="col">{t('attendance.student')}</th>
                      {rows.data.subjects.map((sub) => (
                        <th key={sub.id} scope="col">
                          {sub.name}
                        </th>
                      ))}
                      <th scope="col">{t('results.overall')}</th>
                      <th scope="col">{t('results.grade')}</th>
                      <th scope="col">{t('results.result')}</th>
                      {s.rankScope !== 'none' && <th scope="col">{t('results.rankLabel')}</th>}
                      <th scope="col">{t('results.remark')}</th>
                      {s.can.hold && <th scope="col">{t('results.holdLabel')}</th>}
                      {s.publishedRevision !== null && (
                        <th scope="col">{t('results.reportCard')}</th>
                      )}
                    </tr>
                  </thead>
                  <tbody>
                    {rows.data.rows.map((r) => (
                      <tr key={r.studentId}>
                        <td>{r.rollNo ?? '—'}</td>
                        <th scope="row" style={{ textAlign: 'left', fontWeight: 400 }}>
                          {r.name}
                          <br />
                          <small>{r.groupName}</small>
                        </th>
                        {rows.data!.subjects.map((sub) => {
                          const x = r.subjects.find((y) => y.subjectId === sub.id);
                          return (
                            <td key={sub.id}>
                              {!x || x.status === 'exempt'
                                ? '—'
                                : x.status === 'missing'
                                  ? t('results.missing')
                                  : `${x.grade ?? ''} (${num(x.percent)})`}
                            </td>
                          );
                        })}
                        <td>{metric(r)}</td>
                        <td>{r.grade ?? '—'}</td>
                        <td>{outcomeLabel(r.outcome)}</td>
                        {s.rankScope !== 'none' && <td>{r.rank ?? '—'}</td>}
                        <td>
                          {r.canRemark ? (
                            <div style={{ display: 'flex', gap: 8 }}>
                              <textarea
                                aria-label={t('results.remarkFor', { name: r.name })}
                                maxLength={1000}
                                rows={2}
                                value={remarks[r.studentId] ?? r.remark ?? ''}
                                onChange={(e) =>
                                  setRemarks({ ...remarks, [r.studentId]: e.target.value })
                                }
                                style={{ font: 'inherit', minWidth: 200 }}
                              />
                              {remarks[r.studentId] !== undefined && (
                                <Button
                                  variant="secondary"
                                  disabled={busy}
                                  onClick={() =>
                                    void run(
                                      () =>
                                        regionApi(
                                          tenant,
                                          `/v1/results/sets/${id}/remarks/${r.studentId}`,
                                          {
                                            method: 'PUT',
                                            body: { remark: remarks[r.studentId] },
                                          },
                                        ),
                                      t('results.remarkSaved'),
                                      async () => {
                                        const next = { ...remarks };
                                        delete next[r.studentId];
                                        setRemarks(next);
                                        await rows.reload();
                                      },
                                    )
                                  }
                                >
                                  {t('common.save')}
                                  <span className="eds-sr-only"> {r.name}</span>
                                </Button>
                              )}
                            </div>
                          ) : (
                            (r.remark ?? '')
                          )}
                        </td>
                        {s.can.hold && (
                          <td>
                            {r.hold && <div>{t(`results.hold.${r.hold.reason as 'other'}`)}</div>}
                            <Button
                              variant="secondary"
                              disabled={busy}
                              onClick={() =>
                                void run(
                                  () =>
                                    regionApi(
                                      tenant,
                                      `/v1/results/sets/${id}/holds/${r.studentId}`,
                                      {
                                        method: r.hold ? 'DELETE' : 'PUT',
                                        body: r.hold ? undefined : { reason: holdReason },
                                      },
                                    ),
                                  r.hold ? t('results.released') : t('results.withheld'),
                                  reload,
                                )
                              }
                            >
                              {r.hold ? t('results.release') : t('results.withhold')}
                              <span className="eds-sr-only"> {r.name}</span>
                            </Button>
                          </td>
                        )}
                        {s.publishedRevision !== null && (
                          <td>
                            <Button
                              variant="secondary"
                              disabled={busy}
                              onClick={() =>
                                void run(async () => {
                                  const c = await regionApi<{ url: string }>(
                                    tenant,
                                    `/v1/results/sets/${id}/report-cards/${r.studentId}`,
                                  );
                                  window.location.assign(c.url);
                                })
                              }
                            >
                              {t('results.download')}
                              <span className="eds-sr-only"> {r.name}</span>
                            </Button>
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>
          )}
        </>
      )}
    </PageShell>
  );
}

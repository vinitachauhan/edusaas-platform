'use client';

import Link from 'next/link';
import { type FormEvent, use, useEffect, useRef, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField } from '@edusaas/ui';
import {
  branchOptions,
  downloadFile,
  uploadFile,
  useAction,
  useResource,
  useStructure,
} from '../../lib/org';
import { regionApi } from '../../lib/tenant';
import { useTenant } from '../../lib/use-tenant';

interface ImportJob {
  id: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  entity: 'students' | 'staff';
  mode: 'validate' | 'import';
  filename: string | null;
  result: {
    total: number;
    valid: number;
    imported: number;
    failed: number;
    guardiansCreated: number;
    errors: { row: number; column: string; value: string; message: string }[];
    hasErrorReport: boolean;
  } | null;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
}

const ACCEPT =
  '.csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const busyStatus = (s: ImportJob['status']) => s === 'queued' || s === 'running';

/**
 * Bulk import (ADR 0007 §6): check a file first, then import it. Runs in the
 * background; every rejected row is listed in a downloadable error report.
 */
export function ImportsView() {
  use(browser('Imports belong to the organisation open in this tab.'));
  const { tenant, info, can, error: tenantError } = useTenant();
  const allowed = !!info && can('org.import');
  const { structure } = useStructure(tenant, allowed && can('org.structure.view'));
  const jobs = useResource<ImportJob[]>(tenant, allowed ? '/v1/imports' : null);
  const [entity, setEntity] = useState<'students' | 'staff'>('students');
  const [branchId, setBranchId] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const { notice, error, busy, run } = useAction();
  const reload = jobs.reload;

  // Follow running imports until they finish.
  const running = jobs.data?.some((j) => busyStatus(j.status));
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => void reload(), 2000);
    return () => clearInterval(timer);
  }, [running, reload]);

  if (!tenant) return null;
  const words = info?.tenant.terminology;
  const branches = branchOptions(structure);
  const tenantWide = info?.permissions['org.import']?.includes('tenant') ?? false;
  const entityWord = (e: 'students' | 'staff') =>
    (e === 'students' ? words?.student.plural : words?.staff.plural) ?? e;

  const start = (mode: 'validate' | 'import') => (e?: FormEvent) => {
    e?.preventDefault();
    if (!file) return;
    const q = new URLSearchParams({ entity, mode });
    if (branchId) q.set('branchId', branchId);
    void run(
      () => uploadFile(tenant, `/v1/imports?${q.toString()}`, file),
      mode === 'validate' ? t('imports.checking') : t('imports.importing'),
      reload,
    );
  };
  const report = (j: ImportJob) =>
    run(() => regionApi<{ url: string }>(tenant, `/v1/imports/${j.id}/errors`)).then((r) => {
      if (r) window.location.assign(r.url);
    });
  const template = (format: 'csv' | 'xlsx') =>
    run(() =>
      downloadFile(
        tenant,
        `/v1/imports/template?entity=${entity}&format=${format}`,
        `${entity}-import-template.${format}`,
      ),
    );

  const latest = jobs.data?.[0];
  return (
    <PageShell title={t('imports.title')}>
      <p>
        <Link href="/home">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('imports.title')}</h1>
      {(tenantError || jobs.error) && <Alert tone="error">{tenantError ?? jobs.error}</Alert>}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      {allowed && (
        <>
          <Card title={t('imports.new')}>
            <ol style={{ paddingInlineStart: 20 }}>
              <li>{t('imports.step1')}</li>
              <li>{t('imports.step2')}</li>
              <li>{t('imports.step3')}</li>
            </ol>
            <form onSubmit={start('validate')}>
              <SelectField
                label={t('imports.what')}
                value={entity}
                options={(['students', 'staff'] as const).map((e) => ({
                  value: e,
                  label: entityWord(e),
                }))}
                onChange={(e) => setEntity(e.target.value as 'students' | 'staff')}
              />
              <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginBottom: 16 }}>
                <Button variant="secondary" onClick={() => void template('csv')}>
                  {t('imports.templateCsv')}
                </Button>
                <Button variant="secondary" onClick={() => void template('xlsx')}>
                  {t('imports.templateXlsx')}
                </Button>
              </div>
              {branches.length > 1 && (
                <SelectField
                  label={t('setup.groups.branch')}
                  hint={tenantWide ? t('imports.branchHint') : undefined}
                  value={branchId}
                  options={[
                    ...(tenantWide
                      ? [{ value: '', label: t('imports.branchFromFile') }]
                      : [{ value: '', label: t('common.choose') }]),
                    ...branches,
                  ]}
                  onChange={(e) => setBranchId(e.target.value)}
                  required={!tenantWide}
                />
              )}
              <div style={{ display: 'grid', gap: 4, marginBottom: 16 }}>
                <label htmlFor="import-file" style={{ fontWeight: 600 }}>
                  {t('imports.file')}
                </label>
                <span
                  id="import-file-hint"
                  style={{ color: 'var(--eds-color-text-muted)', fontSize: 14 }}
                >
                  {t('imports.fileHint')}
                </span>
                <input
                  ref={input}
                  id="import-file"
                  type="file"
                  accept={ACCEPT}
                  aria-describedby="import-file-hint"
                  required
                  onChange={(e) => setFile(e.target.files?.[0] ?? null)}
                />
              </div>
              <div role="status" aria-live="polite">
                {notice && <Alert tone="success">{notice}</Alert>}
              </div>
              {error && <Alert tone="error">{error}</Alert>}
              <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                <Button type="submit" disabled={busy || !file || !!running}>
                  {t('imports.check')}
                </Button>
                <Button
                  variant="secondary"
                  onClick={() => start('import')()}
                  disabled={busy || !file || !!running}
                >
                  {t('imports.import')}
                </Button>
              </div>
            </form>
          </Card>

          {latest && (
            <JobResult
              job={latest}
              entityWord={entityWord(latest.entity)}
              onReport={() => void report(latest)}
            />
          )}

          {jobs.data && jobs.data.length > 1 && (
            <Card title={t('imports.history')}>
              <table className="eds-table">
                <thead>
                  <tr>
                    <th scope="col">{t('imports.started')}</th>
                    <th scope="col">{t('imports.what')}</th>
                    <th scope="col">{t('imports.mode')}</th>
                    <th scope="col">{t('imports.status')}</th>
                    <th scope="col">{t('imports.rows')}</th>
                    <th scope="col">
                      <span className="eds-sr-only">{t('common.actions')}</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {jobs.data.slice(1).map((j) => (
                    <tr key={j.id}>
                      <td>{new Date(j.createdAt).toLocaleString()}</td>
                      <td>
                        {entityWord(j.entity)}
                        {j.filename && ` · ${j.filename}`}
                      </td>
                      <td>{t(`imports.mode.${j.mode}`)}</td>
                      <td>{t(`imports.status.${j.status}`)}</td>
                      <td>
                        {j.result
                          ? t(
                              j.mode === 'import'
                                ? 'imports.summaryImport'
                                : 'imports.summaryCheck',
                              {
                                total: j.result.total,
                                ok: j.mode === 'import' ? j.result.imported : j.result.valid,
                                failed: j.result.failed,
                              },
                            )
                          : '—'}
                      </td>
                      <td>
                        {j.result?.hasErrorReport && (
                          <Button variant="secondary" onClick={() => void report(j)}>
                            {t('imports.report')}
                          </Button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Card>
          )}
        </>
      )}
    </PageShell>
  );
}

function JobResult({
  job,
  entityWord,
  onReport,
}: {
  job: ImportJob;
  entityWord: string;
  onReport: () => void;
}) {
  const r = job.result;
  return (
    <Card title={t('imports.latest')}>
      <p role="status" aria-live="polite">
        {entityWord} · {t(`imports.mode.${job.mode}`)} ·{' '}
        <strong>{t(`imports.status.${job.status}`)}</strong>
        {job.filename && ` · ${job.filename}`}
      </p>
      {busyStatus(job.status) && <p>{t('imports.wait')}</p>}
      {job.status === 'failed' && (
        <Alert tone="error">{job.error ?? t('common.error.generic')}</Alert>
      )}
      {r && (
        <>
          <dl style={{ display: 'grid', gridTemplateColumns: 'max-content 1fr', gap: '6px 16px' }}>
            <dt>{t('imports.total')}</dt>
            <dd>{r.total}</dd>
            {job.mode === 'validate' ? (
              <>
                <dt>{t('imports.valid')}</dt>
                <dd>{r.valid}</dd>
              </>
            ) : (
              <>
                <dt>{t('imports.imported')}</dt>
                <dd>{r.imported}</dd>
                {r.guardiansCreated > 0 && (
                  <>
                    <dt>{t('imports.guardiansCreated')}</dt>
                    <dd>{r.guardiansCreated}</dd>
                  </>
                )}
              </>
            )}
            <dt>{t('imports.failed')}</dt>
            <dd>{r.failed}</dd>
          </dl>
          {job.mode === 'validate' && r.failed === 0 && r.total > 0 && (
            <Alert tone="success">{t('imports.allGood')}</Alert>
          )}
          {r.errors.length > 0 && (
            <>
              <h3>{t('imports.errors')}</h3>
              <table className="eds-table">
                <thead>
                  <tr>
                    <th scope="col">{t('imports.row')}</th>
                    <th scope="col">{t('imports.column')}</th>
                    <th scope="col">{t('imports.value')}</th>
                    <th scope="col">{t('imports.problem')}</th>
                  </tr>
                </thead>
                <tbody>
                  {r.errors.map((e, i) => (
                    <tr key={i}>
                      <td>{e.row}</td>
                      <td>{e.column}</td>
                      <td>{e.value}</td>
                      <td>{e.message}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {r.failed > r.errors.length && (
                <p>{t('imports.moreErrors', { n: r.failed - r.errors.length })}</p>
              )}
            </>
          )}
          {r.hasErrorReport && (
            <Button variant="secondary" onClick={onReport} style={{ marginTop: 12 }}>
              {t('imports.report')}
            </Button>
          )}
        </>
      )}
    </Card>
  );
}

'use client';

import Link from 'next/link';
import { type FormEvent, use, useCallback, useEffect, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextField } from '@edusaas/ui';
import { describeError } from '../../lib/errors';
import { type CurrentTenant, regionApi } from '../../lib/tenant';
import { useTenant } from '../../lib/use-tenant';
import { KINDS, kindLabel, type PrivacyRequest, statusLabel } from '../my-data/my-data-view';

interface Detail extends PrivacyRequest {
  events: Array<{
    id: string;
    kind: string;
    actor_type: string;
    actor_name: string | null;
    at: string;
  }>;
  job: { status: string; error: string | null; expiresAt: string | null; deleted: boolean } | null;
}

const when = (v: string | null) => (v ? new Date(v).toLocaleString() : '—');
const OPEN = ['received', 'in_progress'];

/** Answering personal-data requests (DPDP, ADR 0006 §10), for holders of privacy.requests.manage. */
export function PrivacyRequestsView() {
  use(browser('Privacy requests belong to the organisation open in this tab.'));
  const { tenant, info, can, error: tenantError } = useTenant();
  const [status, setStatus] = useState('open');
  const [rows, setRows] = useState<PrivacyRequest[] | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [recording, setRecording] = useState(false);

  const load = useCallback(() => {
    if (!tenant) return Promise.resolve();
    return regionApi<PrivacyRequest[]>(tenant, `/v1/privacy/requests?status=${status}`)
      .then(setRows)
      .catch((e: unknown) => setError(describeError(e)));
  }, [tenant, status]);
  useEffect(() => {
    if (info && can('privacy.requests.manage')) void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [info, load]);

  if (!tenant) return null;
  const show = (id: string) =>
    regionApi<Detail>(tenant, `/v1/privacy/requests/${id}`)
      .then((d) => {
        setDetail(d);
        setError(null);
      })
      .catch((e: unknown) => setError(describeError(e)));
  const fail = (e: unknown) => {
    setNotice(null);
    setError(describeError(e));
  };

  return (
    <PageShell title={info?.tenant.name ?? tenant.name}>
      <p>
        <Link href="/home">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('privacyReq.title')}</h1>
      {(error ?? tenantError) && <Alert tone="error">{error ?? tenantError}</Alert>}
      {notice && <Alert tone="success">{notice}</Alert>}
      {info && !can('privacy.requests.manage') && <Alert>{t('privacyReq.noAccess')}</Alert>}
      {info && can('privacy.requests.manage') && (
        <>
          <p>{t('privacyReq.intro')}</p>
          {detail && (
            <DetailCard
              tenant={tenant}
              d={detail}
              onChanged={(msg) => {
                setNotice(msg);
                setError(null);
                void show(detail.id);
                void load();
              }}
              onClose={() => setDetail(null)}
              fail={fail}
            />
          )}
          <div style={{ display: 'flex', gap: 16, alignItems: 'end', flexWrap: 'wrap' }}>
            <SelectField
              label={t('privacyReq.show')}
              value={status}
              onChange={(e) => setStatus(e.target.value)}
              options={['open', 'all', 'received', 'in_progress', 'completed', 'rejected'].map(
                (s) => ({
                  value: s,
                  label:
                    s === 'open'
                      ? t('privacyReq.open')
                      : s === 'all'
                        ? t('privacyReq.all')
                        : statusLabel(s),
                }),
              )}
            />
            <div style={{ marginBottom: 16 }}>
              <Button variant="secondary" onClick={() => setRecording(!recording)}>
                {t('privacyReq.record')}
              </Button>
            </div>
          </div>
          {recording && (
            <Record
              tenant={tenant}
              onDone={(n) => {
                setRecording(false);
                setNotice(t('privacyReq.recorded', { number: n }));
                void load();
              }}
              fail={fail}
            />
          )}
          {rows && rows.length === 0 && <p>{t('privacyReq.none')}</p>}
          {rows && rows.length > 0 && (
            <table className="eds-table">
              <thead>
                <tr>
                  <th scope="col">{t('privacyReq.number')}</th>
                  <th scope="col">{t('privacyReq.kind')}</th>
                  <th scope="col">{t('privacyReq.person')}</th>
                  <th scope="col">{t('privacyReq.statusLabel')}</th>
                  <th scope="col">{t('privacyReq.due')}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id}>
                    <td>
                      <button
                        type="button"
                        onClick={() => void show(r.id)}
                        style={{
                          background: 'none',
                          border: 'none',
                          padding: 0,
                          color: 'var(--eds-color-primary)',
                          textDecoration: 'underline',
                          cursor: 'pointer',
                        }}
                      >
                        {r.number}
                      </button>
                    </td>
                    <td>{kindLabel(r.kind)}</td>
                    <td>{r.subjectName}</td>
                    <td>{statusLabel(r.status)}</td>
                    <td>
                      {when(r.dueAt)}
                      {r.overdue && <strong> · {t('privacyReq.overdue')}</strong>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <DueDays tenant={tenant} fail={fail} ok={() => setNotice(t('privacyReq.saved'))} />
        </>
      )}
    </PageShell>
  );
}

function DetailCard({
  tenant,
  d,
  onChanged,
  onClose,
  fail,
}: {
  tenant: CurrentTenant;
  d: Detail;
  onChanged: (msg: string) => void;
  onClose: () => void;
  fail: (e: unknown) => void;
}) {
  const [response, setResponse] = useState(d.response ?? '');
  const [kept, setKept] = useState('');
  const open = OPEN.includes(d.status);
  const post = (path: string, body: unknown, msg: string) =>
    regionApi(
      tenant,
      `/v1/privacy/requests/${d.id}${path}`,
      body === undefined ? { method: 'POST' } : { body },
    )
      .then(() => onChanged(msg))
      .catch(fail);
  const download = () =>
    regionApi<{ url: string }>(tenant, `/v1/privacy/requests/${d.id}/export/download`, {
      method: 'POST',
    })
      .then((r) => window.location.assign(r.url))
      .catch(fail);

  return (
    <Card title={`${d.number} · ${kindLabel(d.kind)}`}>
      <dl
        style={{
          margin: 0,
          display: 'grid',
          gridTemplateColumns: 'max-content 1fr',
          gap: '4px 16px',
        }}
      >
        <dt>{t('privacyReq.person')}</dt>
        <dd style={{ margin: 0 }}>
          {d.subjectName}
          {d.subjectContact && ` · ${d.subjectContact}`}
          {!d.subjectUserId && ` · ${t('privacyReq.notLinked')}`}
        </dd>
        <dt>{t('privacyReq.channel')}</dt>
        <dd style={{ margin: 0 }}>
          {t(`privacy.channel.${d.channel}` as 'privacy.channel.self_service')}
        </dd>
        <dt>{t('privacyReq.statusLabel')}</dt>
        <dd style={{ margin: 0 }}>{statusLabel(d.status)}</dd>
        <dt>{t('privacyReq.due')}</dt>
        <dd style={{ margin: 0 }}>
          {when(d.dueAt)}
          {d.overdue && <strong> · {t('privacyReq.overdue')}</strong>}
        </dd>
        <dt>{t('privacyReq.asked')}</dt>
        <dd style={{ margin: 0, whiteSpace: 'pre-wrap' }}>{d.description}</dd>
        {d.job && (
          <>
            <dt>{t('privacyReq.export')}</dt>
            <dd style={{ margin: 0 }}>
              {d.job.deleted
                ? t('privacyReq.export.deleted')
                : `${d.job.status}${d.job.expiresAt ? ` · ${t('privacyReq.until', { at: when(d.job.expiresAt) })}` : ''}`}
              {d.job.error && ` · ${d.job.error}`}
            </dd>
          </>
        )}
      </dl>

      {d.kind === 'access' && open && d.subjectUserId && (
        <p>
          <Button
            variant="secondary"
            onClick={() => void post('/export', undefined, t('privacyReq.export.started'))}
          >
            {d.job ? t('privacyReq.export.again') : t('privacyReq.export.start')}
          </Button>{' '}
          {d.job?.status === 'succeeded' && !d.job.deleted && (
            <Button variant="secondary" onClick={() => void download()}>
              {t('privacyReq.export.download')}
            </Button>
          )}
        </p>
      )}

      {d.kind === 'erasure' && open && d.subjectUserId && !d.outcome && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (window.confirm(t('privacyReq.erase.confirm', { name: d.subjectName })))
              void post('/erase', { kept }, t('privacyReq.erase.done'));
          }}
          style={{
            border: '1px solid var(--eds-color-border)',
            borderRadius: 8,
            padding: 12,
            margin: '12px 0',
          }}
        >
          <p style={{ marginTop: 0 }}>{t('privacyReq.erase.hint')}</p>
          <label style={{ display: 'block', marginBottom: 16 }}>
            {t('privacyReq.erase.kept')}
            <textarea
              required
              rows={3}
              maxLength={2000}
              value={kept}
              onChange={(e) => setKept(e.target.value)}
              style={{ display: 'block', width: '100%' }}
            />
          </label>
          <Button type="submit" variant="danger" disabled={!kept.trim()}>
            {t('privacyReq.erase')}
          </Button>
        </form>
      )}
      {d.outcome != null && <p>{t('privacyReq.erase.applied')}</p>}

      {open && (
        <form onSubmit={(e) => e.preventDefault()} style={{ marginTop: 12 }}>
          <label style={{ display: 'block', marginBottom: 16 }}>
            {t('privacyReq.response')}
            <span style={{ display: 'block', fontSize: 14, color: 'var(--eds-color-text-muted)' }}>
              {t('privacyReq.response.hint')}
            </span>
            <textarea
              rows={4}
              maxLength={10000}
              value={response}
              onChange={(e) => setResponse(e.target.value)}
              style={{ display: 'block', width: '100%' }}
            />
          </label>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {d.status === 'received' && (
              <Button
                variant="secondary"
                onClick={() =>
                  void post(
                    '/status',
                    { status: 'in_progress', response: null },
                    t('privacyReq.started'),
                  )
                }
              >
                {t('privacyReq.start')}
              </Button>
            )}
            <Button
              disabled={!response.trim()}
              onClick={() =>
                void post('/status', { status: 'completed', response }, t('privacyReq.completed'))
              }
            >
              {t('privacyReq.complete')}
            </Button>
            <Button
              variant="danger"
              disabled={!response.trim()}
              onClick={() =>
                void post('/status', { status: 'rejected', response }, t('privacyReq.rejected'))
              }
            >
              {t('privacyReq.reject')}
            </Button>
          </div>
        </form>
      )}
      {!open && d.response && (
        <p>
          <strong>{t('privacyReq.response')}:</strong>{' '}
          <span style={{ whiteSpace: 'pre-wrap' }}>{d.response}</span>
        </p>
      )}

      <details style={{ marginTop: 12 }}>
        <summary>{t('privacyReq.history')}</summary>
        <ol style={{ paddingLeft: 20 }}>
          {d.events.map((e) => (
            <li key={e.id}>
              {when(e.at)} · {e.actor_name ?? e.actor_type} · {e.kind}
            </li>
          ))}
        </ol>
      </details>
      <p>
        <Button variant="secondary" onClick={onClose}>
          {t('common.close')}
        </Button>
      </p>
    </Card>
  );
}

function Record({
  tenant,
  onDone,
  fail,
}: {
  tenant: CurrentTenant;
  onDone: (number: string) => void;
  fail: (e: unknown) => void;
}) {
  const [f, setF] = useState({
    kind: 'access',
    subjectName: '',
    subjectContact: '',
    description: '',
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    regionApi<PrivacyRequest>(tenant, '/v1/privacy/requests', {
      body: {
        kind: f.kind,
        subjectName: f.subjectName,
        subjectContact: f.subjectContact.trim() || null,
        description: f.description,
      },
    })
      .then((r) => onDone(r.number))
      .catch(fail);
  };
  return (
    <Card title={t('privacyReq.record')}>
      <p style={{ marginTop: 0 }}>{t('privacyReq.record.hint')}</p>
      <form onSubmit={submit}>
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
            gap: '0 16px',
          }}
        >
          <SelectField
            label={t('privacyReq.kind')}
            value={f.kind}
            onChange={(e) => setF({ ...f, kind: e.target.value })}
            options={KINDS.map((k) => ({ value: k, label: kindLabel(k) }))}
          />
          <TextField
            label={t('privacyReq.person')}
            required
            maxLength={200}
            value={f.subjectName}
            onChange={(e) => setF({ ...f, subjectName: e.target.value })}
          />
          <TextField
            label={t('privacyReq.contact')}
            maxLength={254}
            value={f.subjectContact}
            onChange={(e) => setF({ ...f, subjectContact: e.target.value })}
          />
        </div>
        <label style={{ display: 'block', marginBottom: 16 }}>
          {t('privacyReq.asked')}
          <textarea
            required
            rows={4}
            maxLength={5000}
            value={f.description}
            onChange={(e) => setF({ ...f, description: e.target.value })}
            style={{ display: 'block', width: '100%' }}
          />
        </label>
        <Button type="submit">{t('privacyReq.record.save')}</Button>
      </form>
    </Card>
  );
}

function DueDays({
  tenant,
  fail,
  ok,
}: {
  tenant: CurrentTenant;
  fail: (e: unknown) => void;
  ok: () => void;
}) {
  const [days, setDays] = useState('');
  useEffect(() => {
    regionApi<{ dueDays: number }>(tenant, '/v1/privacy/settings')
      .then((r) => setDays(String(r.dueDays)))
      .catch(() => undefined);
  }, [tenant]);
  return (
    <Card title={t('privacyReq.settings')}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          regionApi(tenant, '/v1/privacy/settings', {
            method: 'PATCH',
            body: { dueDays: Number(days) },
          })
            .then(ok)
            .catch(fail);
        }}
        style={{ display: 'flex', gap: 16, alignItems: 'end', flexWrap: 'wrap' }}
      >
        <TextField
          label={t('privacyReq.dueDays')}
          hint={t('privacyReq.dueDays.hint')}
          type="number"
          min={1}
          max={90}
          required
          value={days}
          onChange={(e) => setDays(e.target.value)}
        />
        <div style={{ marginBottom: 16 }}>
          <Button type="submit">{t('common.save')}</Button>
        </div>
      </form>
    </Card>
  );
}

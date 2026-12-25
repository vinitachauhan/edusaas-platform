'use client';

import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { type MessageKey, t } from '@edusaas/i18n';
import { Alert, Button, Card, SelectField, TextField } from '@edusaas/ui';
import { cp } from '../../lib/api';
import { describeError } from '../../lib/errors';
import { when } from '../../lib/staff';

interface Segment {
  regions?: string[];
  countries?: string[];
  plans?: string[];
  orgTypes?: string[];
  states?: string[];
  tenantIds?: string[];
}
interface Row {
  id: string;
  title: string;
  kind: 'info' | 'maintenance' | 'feature';
  channels: Array<'banner' | 'email'>;
  segment: Segment;
  starts_at: string;
  ends_at: string | null;
  published_at: string | null;
  cancelled_at: string | null;
  emailed_at: string | null;
  sent: number | string;
  failed: number | string;
}
interface Detail extends Omit<Row, 'sent' | 'failed'> {
  body: string;
  html: string;
  reach: { tenants: number; of: number };
  deliveries: Array<{
    tenant_id: string;
    name: string | null;
    status: string;
    recipients: number;
    attempts: number;
    error: string | null;
  }>;
}

const list = (s: string) =>
  s
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
const SEGMENT_FIELDS = [
  'regions',
  'countries',
  'plans',
  'orgTypes',
  'states',
  'tenantIds',
] as const;

/** datetime-local value for a Date, in the browser's time zone. */
const local = (d: Date) =>
  new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);

const blank = () => ({
  title: '',
  body: '',
  kind: 'info' as Row['kind'],
  banner: true,
  email: false,
  startsAt: local(new Date()),
  endsAt: '',
  seg: Object.fromEntries(SEGMENT_FIELDS.map((k) => [k, ''])) as Record<
    (typeof SEGMENT_FIELDS)[number],
    string
  >,
});

const segmentText = (s: Segment) =>
  SEGMENT_FIELDS.filter((k) => s[k]?.length)
    .map((k) => `${t(`admin.ann.seg.${k}` as MessageKey)}: ${s[k]!.join(', ')}`)
    .join(' · ') || t('admin.ann.everyone');

const state = (a: Pick<Row, 'published_at' | 'cancelled_at' | 'ends_at' | 'starts_at'>) =>
  a.cancelled_at
    ? 'cancelled'
    : !a.published_at
      ? 'draft'
      : a.ends_at && new Date(a.ends_at) < new Date()
        ? 'ended'
        : new Date(a.starts_at) > new Date()
          ? 'scheduled'
          : 'live';

/** Announcements (ADR 0006 §8): banners and email to a segment of tenants. */
export function AnnouncementsView() {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [f, setF] = useState(blank);
  const [editing, setEditing] = useState<string | null>(null);
  const [reach, setReach] = useState<{ tenants: number; of: number } | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(
    () =>
      cp<Row[]>('/v1/announcements')
        .then(setRows)
        .catch((e: unknown) => setError(describeError(e))),
    [],
  );
  useEffect(() => {
    void load();
  }, [load]);

  const segment = (): Segment => {
    const s: Segment = {};
    for (const k of SEGMENT_FIELDS) {
      const v = list(f.seg[k]);
      if (v.length)
        s[k] =
          k === 'countries' || k === 'regions'
            ? v.map((x) => (k === 'countries' ? x.toUpperCase() : x.toLowerCase()))
            : v;
    }
    return s;
  };
  const fail = (e: unknown) => {
    setNotice(null);
    setError(describeError(e));
  };
  const checkReach = () =>
    cp<{ tenants: number; of: number }>('/v1/announcements/reach', { body: { segment: segment() } })
      .then(setReach)
      .catch(fail);

  const save = (e: FormEvent) => {
    e.preventDefault();
    const body = {
      title: f.title,
      body: f.body,
      kind: f.kind,
      channels: [...(f.banner ? ['banner'] : []), ...(f.email ? ['email'] : [])],
      segment: segment(),
      startsAt: new Date(f.startsAt).toISOString(),
      endsAt: f.endsAt ? new Date(f.endsAt).toISOString() : null,
    };
    cp<Detail>(editing ? `/v1/announcements/${editing}` : '/v1/announcements', {
      method: editing ? 'PUT' : 'POST',
      body,
    })
      .then((d) => {
        setDetail(d);
        setEditing(null);
        setF(blank());
        setReach(null);
        setError(null);
        setNotice(t('admin.ann.savedDraft'));
        return load();
      })
      .catch(fail);
  };
  const show = (id: string) => cp<Detail>(`/v1/announcements/${id}`).then(setDetail).catch(fail);
  const edit = (d: Detail) => {
    setEditing(d.id);
    setF({
      title: d.title,
      body: d.body,
      kind: d.kind,
      banner: d.channels.includes('banner'),
      email: d.channels.includes('email'),
      startsAt: local(new Date(d.starts_at)),
      endsAt: d.ends_at ? local(new Date(d.ends_at)) : '',
      seg: Object.fromEntries(
        SEGMENT_FIELDS.map((k) => [k, (d.segment[k] ?? []).join(', ')]),
      ) as ReturnType<typeof blank>['seg'],
    });
    setDetail(null);
  };
  const act = (d: Detail, what: 'publish' | 'cancel') => {
    const msg =
      what === 'publish'
        ? t('admin.ann.publishConfirm', { count: d.reach.tenants })
        : t('admin.ann.cancelConfirm');
    if (!window.confirm(msg)) return;
    cp<Detail>(`/v1/announcements/${d.id}/${what}`, { method: 'POST' })
      .then((x) => {
        setDetail(x);
        setNotice(t(what === 'publish' ? 'admin.ann.published' : 'admin.ann.cancelled'));
        return load();
      })
      .catch(fail);
  };

  return (
    <>
      {error && <Alert tone="error">{error}</Alert>}
      {notice && <Alert tone="success">{notice}</Alert>}
      {detail && (
        <Card title={detail.title}>
          <p style={{ marginTop: 0 }}>
            {t(`admin.ann.kind.${detail.kind}` as MessageKey)} ·{' '}
            {detail.channels.map((c) => t(`admin.ann.channel.${c}` as MessageKey)).join(', ')} ·{' '}
            {t(`admin.ann.state.${state(detail)}` as MessageKey)}
            <br />
            {when(detail.starts_at)} →{' '}
            {detail.ends_at ? when(detail.ends_at) : t('admin.ann.noEnd')}
            <br />
            {segmentText(detail.segment)} ·{' '}
            {t('admin.ann.reach', { tenants: detail.reach.tenants, of: detail.reach.of })}
          </p>
          <div
            style={{ border: '1px solid var(--eds-color-border)', borderRadius: 8, padding: 12 }}
            dangerouslySetInnerHTML={{ __html: detail.html }}
          />
          {detail.deliveries.length > 0 && (
            <details style={{ marginTop: 12 }}>
              <summary>{t('admin.ann.deliveries', { count: detail.deliveries.length })}</summary>
              <table className="eds-table">
                <thead>
                  <tr>
                    <th scope="col">{t('admin.support.tenant')}</th>
                    <th scope="col">{t('admin.ann.deliveryStatus')}</th>
                    <th scope="col">{t('admin.ann.recipients')}</th>
                    <th scope="col">{t('admin.ann.error')}</th>
                  </tr>
                </thead>
                <tbody>
                  {detail.deliveries.map((x) => (
                    <tr key={x.tenant_id}>
                      <td>{x.name ?? x.tenant_id}</td>
                      <td>{x.status}</td>
                      <td>{x.recipients}</td>
                      <td>{x.error ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </details>
          )}
          <div style={{ display: 'flex', gap: 8, marginTop: 12, flexWrap: 'wrap' }}>
            {!detail.published_at && !detail.cancelled_at && (
              <>
                <Button onClick={() => act(detail, 'publish')}>{t('admin.ann.publish')}</Button>
                <Button variant="secondary" onClick={() => edit(detail)}>
                  {t('common.edit')}
                </Button>
              </>
            )}
            {!detail.cancelled_at && (
              <Button variant="danger" onClick={() => act(detail, 'cancel')}>
                {t('admin.ann.cancel')}
              </Button>
            )}
            <Button variant="secondary" onClick={() => setDetail(null)}>
              {t('common.close')}
            </Button>
          </div>
        </Card>
      )}
      <Card title={editing ? t('admin.ann.edit') : t('admin.ann.new')}>
        <form onSubmit={save}>
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
              gap: '0 16px',
            }}
          >
            <TextField
              label={t('admin.ann.title')}
              required
              maxLength={150}
              value={f.title}
              onChange={(e) => setF({ ...f, title: e.target.value })}
            />
            <SelectField
              label={t('admin.ann.kindLabel')}
              value={f.kind}
              onChange={(e) => setF({ ...f, kind: e.target.value as Row['kind'] })}
              options={(['info', 'maintenance', 'feature'] as const).map((k) => ({
                value: k,
                label: t(`admin.ann.kind.${k}` as MessageKey),
              }))}
            />
            <TextField
              label={t('admin.ann.startsAt')}
              type="datetime-local"
              required
              value={f.startsAt}
              onChange={(e) => setF({ ...f, startsAt: e.target.value })}
            />
            <TextField
              label={t('admin.ann.endsAt')}
              type="datetime-local"
              value={f.endsAt}
              onChange={(e) => setF({ ...f, endsAt: e.target.value })}
            />
          </div>
          <fieldset style={{ border: 'none', padding: 0, marginBottom: 16 }}>
            <legend>{t('admin.ann.channels')}</legend>
            <label style={{ marginRight: 16 }}>
              <input
                type="checkbox"
                checked={f.banner}
                onChange={(e) => setF({ ...f, banner: e.target.checked })}
              />{' '}
              {t('admin.ann.channel.banner')}
            </label>
            <label>
              <input
                type="checkbox"
                checked={f.email}
                onChange={(e) => setF({ ...f, email: e.target.checked })}
              />{' '}
              {t('admin.ann.channel.email')}
            </label>
          </fieldset>
          <label style={{ display: 'block', marginBottom: 16 }}>
            {t('admin.ann.body')}
            <span style={{ display: 'block', fontSize: 14, color: 'var(--eds-color-text-muted)' }}>
              {t('admin.kb.body.hint')}
            </span>
            <textarea
              required
              rows={6}
              maxLength={5000}
              value={f.body}
              onChange={(e) => setF({ ...f, body: e.target.value })}
              style={{ display: 'block', width: '100%' }}
            />
          </label>
          <fieldset
            style={{
              border: '1px solid var(--eds-color-border)',
              borderRadius: 8,
              padding: 12,
              marginBottom: 16,
            }}
          >
            <legend>{t('admin.ann.segment')}</legend>
            <p style={{ marginTop: 0, fontSize: 14 }}>{t('admin.ann.segment.hint')}</p>
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
                gap: '0 16px',
              }}
            >
              {SEGMENT_FIELDS.map((k) => (
                <TextField
                  key={k}
                  label={t(`admin.ann.seg.${k}` as MessageKey)}
                  hint={t(`admin.ann.seg.${k}.hint` as MessageKey)}
                  value={f.seg[k]}
                  onChange={(e) => {
                    setReach(null);
                    setF({ ...f, seg: { ...f.seg, [k]: e.target.value } });
                  }}
                />
              ))}
            </div>
            <Button variant="secondary" onClick={() => void checkReach()}>
              {t('admin.ann.checkReach')}
            </Button>{' '}
            {reach && (
              <span role="status">
                {t('admin.ann.reach', { tenants: reach.tenants, of: reach.of })}
              </span>
            )}
          </fieldset>
          <div style={{ display: 'flex', gap: 8 }}>
            <Button type="submit" disabled={!f.banner && !f.email}>
              {t('admin.ann.saveDraft')}
            </Button>
            {editing && (
              <Button
                variant="secondary"
                onClick={() => {
                  setEditing(null);
                  setF(blank());
                }}
              >
                {t('common.cancel')}
              </Button>
            )}
          </div>
        </form>
      </Card>
      {rows && (
        <table className="eds-table">
          <thead>
            <tr>
              <th scope="col">{t('admin.ann.title')}</th>
              <th scope="col">{t('admin.ann.kindLabel')}</th>
              <th scope="col">{t('admin.ann.segment')}</th>
              <th scope="col">{t('admin.ann.window')}</th>
              <th scope="col">{t('admin.ann.stateLabel')}</th>
              <th scope="col">{t('admin.ann.emails')}</th>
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
                    {r.title}
                  </button>
                </td>
                <td>{t(`admin.ann.kind.${r.kind}` as MessageKey)}</td>
                <td>{segmentText(r.segment)}</td>
                <td>
                  {when(r.starts_at)} → {r.ends_at ? when(r.ends_at) : t('admin.ann.noEnd')}
                </td>
                <td>{t(`admin.ann.state.${state(r)}` as MessageKey)}</td>
                <td>
                  {r.channels.includes('email')
                    ? t('admin.ann.sentFailed', { sent: Number(r.sent), failed: Number(r.failed) })
                    : '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

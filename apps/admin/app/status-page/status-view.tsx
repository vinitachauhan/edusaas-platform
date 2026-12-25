'use client';

import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { type MessageKey, t } from '@edusaas/i18n';
import { Alert, Button, Card, SelectField, TextField } from '@edusaas/ui';
import { cp } from '../../lib/api';
import { describeError } from '../../lib/errors';
import { when } from '../../lib/staff';

interface Component {
  key: string;
  name: string;
  description: string;
  region: 'in' | 'us' | null;
  sort: number;
  active: boolean;
}
interface Incident {
  id: string;
  kind: 'incident' | 'maintenance';
  title: string;
  status: string;
  impact: string;
  components: string[];
  scheduled_start: string | null;
  scheduled_end: string | null;
  started_at: string;
  resolved_at: string | null;
}
interface IncidentDetail extends Incident {
  updates: Array<{ id: string; status: string; body: string; created_at: string }>;
}

const IMPACTS = ['none', 'minor', 'major', 'critical'] as const;
const INCIDENT_STEPS = ['investigating', 'identified', 'monitoring', 'resolved'] as const;
const MAINTENANCE_STEPS = ['scheduled', 'in_progress', 'completed'] as const;
const FINAL = ['resolved', 'completed'];

/** Status page management (ADR 0006 §9): components, incidents and planned maintenance. */
export function StatusView() {
  const [components, setComponents] = useState<Component[] | null>(null);
  const [incidents, setIncidents] = useState<Incident[] | null>(null);
  const [detail, setDetail] = useState<IncidentDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const fail = (e: unknown) => {
    setNotice(null);
    setError(describeError(e));
  };
  const load = useCallback(
    () =>
      Promise.all([
        cp<Component[]>('/v1/status/components'),
        cp<Incident[]>('/v1/status/incidents'),
      ])
        .then(([c, i]) => {
          setComponents(c);
          setIncidents(i);
        })
        .catch((e: unknown) => setError(describeError(e))),
    [],
  );
  useEffect(() => {
    void load();
  }, [load]);
  const show = (id: string) =>
    cp<IncidentDetail>(`/v1/status/incidents/${id}`).then(setDetail).catch(fail);

  return (
    <>
      <p>
        <a
          href={`${process.env.NEXT_PUBLIC_WEB_URL ?? 'http://localhost:3000'}/status`}
          target="_blank"
          rel="noopener noreferrer"
        >
          {t('admin.status.viewPublic')}
        </a>
      </p>
      {error && <Alert tone="error">{error}</Alert>}
      {notice && <Alert tone="success">{notice}</Alert>}
      {detail && (
        <IncidentCard
          detail={detail}
          onClose={() => setDetail(null)}
          onUpdated={(d) => {
            setDetail(d);
            setNotice(t('admin.status.updatePosted'));
            void load();
          }}
          fail={fail}
        />
      )}
      {components && (
        <NewIncident
          components={components.filter((c) => c.active)}
          onOpened={(id) => {
            setNotice(t('admin.status.opened'));
            void load().then(() => show(id));
          }}
          fail={fail}
        />
      )}
      <Card title={t('admin.status.incidents')}>
        {!incidents?.length ? (
          <p>{t('admin.status.noIncidents')}</p>
        ) : (
          <table className="eds-table">
            <thead>
              <tr>
                <th scope="col">{t('admin.status.title')}</th>
                <th scope="col">{t('admin.status.kind')}</th>
                <th scope="col">{t('admin.status.state')}</th>
                <th scope="col">{t('admin.status.impact')}</th>
                <th scope="col">{t('admin.status.when')}</th>
              </tr>
            </thead>
            <tbody>
              {incidents.map((i) => (
                <tr key={i.id}>
                  <td>
                    <button
                      type="button"
                      onClick={() => void show(i.id)}
                      style={{
                        background: 'none',
                        border: 'none',
                        padding: 0,
                        color: 'var(--eds-color-primary)',
                        textDecoration: 'underline',
                        cursor: 'pointer',
                      }}
                    >
                      {i.title}
                    </button>
                    <br />
                    <small>{i.components.join(', ')}</small>
                  </td>
                  <td>{t(`admin.status.kind.${i.kind}` as MessageKey)}</td>
                  <td>{t(`status.state.${i.status}` as MessageKey)}</td>
                  <td>{t(`admin.status.impact.${i.impact}` as MessageKey)}</td>
                  <td>{when(i.scheduled_start ?? i.started_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
      {components && (
        <Components
          rows={components}
          onSaved={setComponents}
          fail={fail}
          ok={() => setNotice(t('admin.saved'))}
        />
      )}
    </>
  );
}

function IncidentCard({
  detail,
  onClose,
  onUpdated,
  fail,
}: {
  detail: IncidentDetail;
  onClose: () => void;
  onUpdated: (d: IncidentDetail) => void;
  fail: (e: unknown) => void;
}) {
  const steps = detail.kind === 'incident' ? INCIDENT_STEPS : MAINTENANCE_STEPS;
  const [status, setStatus] = useState<string>(detail.status);
  const [impact, setImpact] = useState(detail.impact);
  const [message, setMessage] = useState('');
  const closed = FINAL.includes(detail.status);
  const post = (e: FormEvent) => {
    e.preventDefault();
    cp(`/v1/status/incidents/${detail.id}/updates`, {
      body: { status, message, ...(detail.kind === 'incident' ? { impact } : {}) },
    })
      .then(() => cp<IncidentDetail>(`/v1/status/incidents/${detail.id}`))
      .then((d) => {
        setMessage('');
        onUpdated(d);
      })
      .catch(fail);
  };
  return (
    <Card title={detail.title}>
      <p style={{ marginTop: 0 }}>
        {t(`admin.status.kind.${detail.kind}` as MessageKey)} ·{' '}
        {t(`status.state.${detail.status}` as MessageKey)} ·{' '}
        {t(`admin.status.impact.${detail.impact}` as MessageKey)}
        <br />
        {detail.components.join(', ')}
        {detail.scheduled_start && (
          <>
            <br />
            {when(detail.scheduled_start)} → {when(detail.scheduled_end)}
          </>
        )}
      </p>
      <ol style={{ paddingLeft: 20 }}>
        {detail.updates.map((u) => (
          <li key={u.id}>
            <strong>{t(`status.state.${u.status}` as MessageKey)}</strong> · {when(u.created_at)}
            <div style={{ whiteSpace: 'pre-wrap' }}>{u.body}</div>
          </li>
        ))}
      </ol>
      {!closed && (
        <form onSubmit={post}>
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
              gap: '0 16px',
            }}
          >
            <SelectField
              label={t('admin.status.state')}
              value={status}
              onChange={(e) => setStatus(e.target.value)}
              options={steps.map((s) => ({
                value: s,
                label: t(`status.state.${s}` as MessageKey),
              }))}
            />
            {detail.kind === 'incident' && (
              <SelectField
                label={t('admin.status.impact')}
                value={impact}
                onChange={(e) => setImpact(e.target.value)}
                options={IMPACTS.map((i) => ({
                  value: i,
                  label: t(`admin.status.impact.${i}` as MessageKey),
                }))}
              />
            )}
          </div>
          <label style={{ display: 'block', marginBottom: 16 }}>
            {t('admin.status.message')}
            <textarea
              required
              rows={4}
              maxLength={5000}
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              style={{ display: 'block', width: '100%' }}
            />
          </label>
          <Button type="submit" disabled={!message.trim()}>
            {t('admin.status.postUpdate')}
          </Button>
        </form>
      )}
      <p>
        <Button variant="secondary" onClick={onClose}>
          {t('common.close')}
        </Button>
      </p>
    </Card>
  );
}

function NewIncident({
  components,
  onOpened,
  fail,
}: {
  components: Component[];
  onOpened: (id: string) => void;
  fail: (e: unknown) => void;
}) {
  const blank = {
    kind: 'incident' as Incident['kind'],
    title: '',
    impact: 'minor',
    components: [] as string[],
    scheduledStart: '',
    scheduledEnd: '',
    message: '',
  };
  const [f, setF] = useState(blank);
  const [open, setOpen] = useState(false);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const body = {
      kind: f.kind,
      title: f.title,
      impact: f.kind === 'maintenance' ? 'none' : f.impact,
      components: f.components,
      scheduledStart:
        f.kind === 'maintenance' && f.scheduledStart
          ? new Date(f.scheduledStart).toISOString()
          : null,
      scheduledEnd:
        f.kind === 'maintenance' && f.scheduledEnd ? new Date(f.scheduledEnd).toISOString() : null,
      message: f.message,
    };
    cp<Incident>('/v1/status/incidents', { body })
      .then((i) => {
        setF(blank);
        setOpen(false);
        onOpened(i.id);
      })
      .catch(fail);
  };
  if (!open)
    return (
      <p>
        <Button onClick={() => setOpen(true)}>{t('admin.status.new')}</Button>
      </p>
    );
  return (
    <Card title={t('admin.status.new')}>
      <form onSubmit={submit}>
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
            gap: '0 16px',
          }}
        >
          <SelectField
            label={t('admin.status.kind')}
            value={f.kind}
            onChange={(e) => setF({ ...f, kind: e.target.value as Incident['kind'] })}
            options={(['incident', 'maintenance'] as const).map((k) => ({
              value: k,
              label: t(`admin.status.kind.${k}` as MessageKey),
            }))}
          />
          <TextField
            label={t('admin.status.title')}
            required
            maxLength={200}
            value={f.title}
            onChange={(e) => setF({ ...f, title: e.target.value })}
          />
          {f.kind === 'incident' ? (
            <SelectField
              label={t('admin.status.impact')}
              value={f.impact}
              onChange={(e) => setF({ ...f, impact: e.target.value })}
              options={IMPACTS.map((i) => ({
                value: i,
                label: t(`admin.status.impact.${i}` as MessageKey),
              }))}
            />
          ) : (
            <>
              <TextField
                label={t('admin.status.start')}
                type="datetime-local"
                required
                value={f.scheduledStart}
                onChange={(e) => setF({ ...f, scheduledStart: e.target.value })}
              />
              <TextField
                label={t('admin.status.end')}
                type="datetime-local"
                required
                value={f.scheduledEnd}
                onChange={(e) => setF({ ...f, scheduledEnd: e.target.value })}
              />
            </>
          )}
        </div>
        <fieldset style={{ border: 'none', padding: 0, marginBottom: 16 }}>
          <legend>{t('admin.status.affected')}</legend>
          {components.map((c) => (
            <label key={c.key} style={{ marginRight: 16 }}>
              <input
                type="checkbox"
                checked={f.components.includes(c.key)}
                onChange={(e) =>
                  setF({
                    ...f,
                    components: e.target.checked
                      ? [...f.components, c.key]
                      : f.components.filter((x) => x !== c.key),
                  })
                }
              />{' '}
              {c.name}
            </label>
          ))}
        </fieldset>
        <label style={{ display: 'block', marginBottom: 16 }}>
          {t('admin.status.message')}
          <textarea
            required
            rows={4}
            maxLength={5000}
            value={f.message}
            onChange={(e) => setF({ ...f, message: e.target.value })}
            style={{ display: 'block', width: '100%' }}
          />
        </label>
        <div style={{ display: 'flex', gap: 8 }}>
          <Button type="submit" disabled={!f.components.length}>
            {t('admin.status.post')}
          </Button>
          <Button variant="secondary" onClick={() => setOpen(false)}>
            {t('common.cancel')}
          </Button>
        </div>
      </form>
    </Card>
  );
}

function Components({
  rows,
  onSaved,
  fail,
  ok,
}: {
  rows: Component[];
  onSaved: (c: Component[]) => void;
  fail: (e: unknown) => void;
  ok: () => void;
}) {
  const [edit, setEdit] = useState<(Component & { isNew: boolean }) | null>(null);
  const save = (e: FormEvent) => {
    e.preventDefault();
    if (!edit) return;
    const { key, isNew: _n, ...body } = edit;
    cp<Component[]>(`/v1/status/components/${encodeURIComponent(key)}`, { method: 'PUT', body })
      .then((c) => {
        onSaved(c);
        setEdit(null);
        ok();
      })
      .catch(fail);
  };
  return (
    <Card title={t('admin.status.components')}>
      <table className="eds-table">
        <thead>
          <tr>
            <th scope="col">{t('admin.sla.name')}</th>
            <th scope="col">{t('admin.status.region')}</th>
            <th scope="col">{t('admin.support.active')}</th>
            <th scope="col">{t('common.actions')}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((c) => (
            <tr key={c.key}>
              <td>
                {c.name} <code>{c.key}</code>
                {c.description && (
                  <>
                    <br />
                    <small>{c.description}</small>
                  </>
                )}
              </td>
              <td>{c.region ? c.region.toUpperCase() : t('admin.status.global')}</td>
              <td>{c.active ? t('common.yes') : t('common.no')}</td>
              <td>
                <Button variant="secondary" onClick={() => setEdit({ ...c, isNew: false })}>
                  {t('common.edit')}
                </Button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {!edit && (
        <Button
          variant="secondary"
          onClick={() =>
            setEdit({
              key: '',
              name: '',
              description: '',
              region: null,
              sort: rows.length * 10,
              active: true,
              isNew: true,
            })
          }
        >
          {t('admin.status.addComponent')}
        </Button>
      )}
      {edit && (
        <form
          onSubmit={save}
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
            gap: '0 16px',
            marginTop: 16,
          }}
        >
          <TextField
            label={t('admin.sla.key')}
            required
            disabled={!edit.isNew}
            pattern="[a-z][a-z0-9_]{1,39}"
            value={edit.key}
            onChange={(e) => setEdit({ ...edit, key: e.target.value })}
          />
          <TextField
            label={t('admin.sla.name')}
            required
            maxLength={100}
            value={edit.name}
            onChange={(e) => setEdit({ ...edit, name: e.target.value })}
          />
          <TextField
            label={t('admin.support.description')}
            maxLength={300}
            value={edit.description}
            onChange={(e) => setEdit({ ...edit, description: e.target.value })}
          />
          <SelectField
            label={t('admin.status.region')}
            value={edit.region ?? ''}
            onChange={(e) =>
              setEdit({ ...edit, region: (e.target.value || null) as Component['region'] })
            }
            options={[
              { value: '', label: t('admin.status.global') },
              { value: 'in', label: 'IN' },
              { value: 'us', label: 'US' },
            ]}
          />
          <TextField
            label={t('admin.support.sort')}
            type="number"
            min={0}
            max={1000}
            value={String(edit.sort)}
            onChange={(e) => setEdit({ ...edit, sort: Number(e.target.value) })}
          />
          <label style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 16 }}>
            <input
              type="checkbox"
              checked={edit.active}
              onChange={(e) => setEdit({ ...edit, active: e.target.checked })}
            />
            {t('admin.support.active')}
          </label>
          <div style={{ gridColumn: '1 / -1', display: 'flex', gap: 8 }}>
            <Button type="submit">{t('common.save')}</Button>
            <Button variant="secondary" onClick={() => setEdit(null)}>
              {t('common.cancel')}
            </Button>
          </div>
        </form>
      )}
    </Card>
  );
}

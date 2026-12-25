'use client';

import Link from 'next/link';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { type MessageKey, t } from '@edusaas/i18n';
import { Alert, Button, Card, SelectField, TextField } from '@edusaas/ui';
import { cp } from '../../lib/api';
import { describeError } from '../../lib/errors';
import { useStaff, when } from '../../lib/staff';

export interface Meta {
  queues: Array<{ key: string; name: string; tier: string; active: boolean }>;
  agents: Array<{ id: string; display_name: string }>;
  canned: Array<{ id: string; title: string; queue_key: string | null }>;
  tracker: string | null;
}

interface Row {
  id: string;
  number: string;
  subject: string;
  tenant_name: string | null;
  requester_name: string;
  channel: string;
  category: string;
  priority: string;
  status: string;
  queue_key: string;
  assignee_name: string | null;
  first_response_due_at: string | null;
  resolution_due_at: string | null;
  first_response_breached_at: string | null;
  resolution_breached_at: string | null;
  updated_at: string;
}

export const STATUSES = [
  'new',
  'open',
  'pending_tenant',
  'escalated',
  'resolved',
  'closed',
] as const;
export const PRIORITIES = ['P1', 'P2', 'P3', 'P4'] as const;
export const CATEGORIES = [
  'how_to',
  'account',
  'billing',
  'configuration',
  'data_fix',
  'bug',
  'other',
] as const;

export const statusLabel = (s: string) => t(`admin.support.status.${s}` as MessageKey);
export const categoryLabel = (c: string) => t(`support.category.${c}` as MessageKey);

/** Due time, or how late it is, for the queue. */
function Due({ due, breached }: { due: string | null; breached: string | null }) {
  if (breached)
    return (
      <strong style={{ color: 'var(--eds-color-danger)' }}>{t('admin.support.breached')}</strong>
    );
  if (!due) return <span>{t('admin.support.paused')}</span>;
  return <span>{when(due)}</span>;
}

/** The support queue (ADR 0006 §3): filters, urgent first, SLA due times. */
export function DeskView() {
  const { me, can } = useStaff();
  const [meta, setMeta] = useState<Meta | null>(null);
  const [rows, setRows] = useState<Row[] | null>(null);
  const [f, setF] = useState({ queue: '', status: 'open', assignee: '', breached: '', q: '' });
  const [error, setError] = useState<string | null>(null);
  const [showNew, setShowNew] = useState(false);

  useEffect(() => {
    cp<Meta>('/v1/support/meta')
      .then(setMeta)
      .catch((e: unknown) => setError(describeError(e)));
  }, []);

  const load = useCallback(() => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(f)) if (v) qs.set(k, v);
    return cp<{ tickets: Row[] } | Row[]>(`/v1/support/tickets?${qs}`)
      .then((r) => setRows(Array.isArray(r) ? r : r.tickets))
      .catch((e: unknown) => setError(describeError(e)));
  }, [f]);
  useEffect(() => {
    void load();
  }, [load]);

  const set = (k: keyof typeof f) => ({
    value: f[k],
    onChange: (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value }),
  });

  return (
    <>
      {error && <Alert tone="error">{error}</Alert>}
      <nav
        aria-label={t('admin.support.title')}
        style={{ display: 'flex', gap: 16, marginBottom: 16, flexWrap: 'wrap' }}
      >
        <Link href="/support/report">{t('admin.support.report')}</Link>
        {can('sla.view', 'sla.manage', 'tickets.assign') && (
          <Link href="/support/settings">{t('admin.support.settings')}</Link>
        )}
        <Button variant="secondary" onClick={() => setShowNew(!showNew)}>
          {t('admin.support.new')}
        </Button>
      </nav>
      {showNew && <NewTicket onCreated={() => void load().then(() => setShowNew(false))} />}
      <form
        onSubmit={(e) => e.preventDefault()}
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))',
          gap: '0 16px',
        }}
        aria-label={t('admin.support.filters')}
      >
        <SelectField
          label={t('admin.support.queue')}
          {...set('queue')}
          options={[
            { value: '', label: t('admin.support.all') },
            ...(meta?.queues ?? []).map((q) => ({ value: q.key, label: q.name })),
          ]}
        />
        <SelectField
          label={t('admin.support.statusLabel')}
          {...set('status')}
          options={[
            { value: 'open', label: t('admin.support.status.allOpen') },
            { value: 'all', label: t('admin.support.all') },
            ...STATUSES.map((s) => ({ value: s, label: statusLabel(s) })),
          ]}
        />
        <SelectField
          label={t('admin.support.assignee')}
          {...set('assignee')}
          options={[
            { value: '', label: t('admin.support.anyone') },
            { value: 'me', label: t('admin.support.me', { name: me.displayName }) },
            { value: 'unassigned', label: t('admin.support.unassigned') },
            ...(meta?.agents ?? []).map((a) => ({ value: a.id, label: a.display_name })),
          ]}
        />
        <SelectField
          label={t('admin.support.sla')}
          {...set('breached')}
          options={[
            { value: '', label: t('admin.support.all') },
            { value: 'true', label: t('admin.support.breachedOnly') },
          ]}
        />
        <TextField label={t('admin.support.search')} maxLength={100} {...set('q')} />
      </form>
      {!rows ? (
        <p>{t('common.loading')}</p>
      ) : rows.length === 0 ? (
        <p>{t('admin.support.none')}</p>
      ) : (
        <div style={{ overflowX: 'auto' }}>
          <table className="eds-table">
            <caption style={{ textAlign: 'left' }}>
              {t('admin.support.count', { count: rows.length })}
            </caption>
            <thead>
              <tr>
                <th scope="col">{t('admin.support.number')}</th>
                <th scope="col">{t('admin.support.subject')}</th>
                <th scope="col">{t('admin.support.tenant')}</th>
                <th scope="col">{t('admin.support.priority')}</th>
                <th scope="col">{t('admin.support.statusLabel')}</th>
                <th scope="col">{t('admin.support.assignee')}</th>
                <th scope="col">{t('admin.support.firstResponseDue')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id}>
                  <td>
                    <Link href={`/support/ticket?id=${r.id}`}>{r.number}</Link>
                  </td>
                  <td>
                    {r.subject}
                    <br />
                    <small>
                      {r.requester_name} · {t(`admin.support.channel.${r.channel}` as MessageKey)} ·{' '}
                      {categoryLabel(r.category)}
                    </small>
                  </td>
                  <td>{r.tenant_name ?? t('admin.support.noTenant')}</td>
                  <td>{r.priority}</td>
                  <td>{statusLabel(r.status)}</td>
                  <td>{r.assignee_name ?? '—'}</td>
                  <td>
                    <Due
                      due={r.first_response_due_at ?? r.resolution_due_at}
                      breached={r.first_response_breached_at ?? r.resolution_breached_at}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

/** Logs a request that came by phone, or that an agent raises for a tenant. */
function NewTicket({ onCreated }: { onCreated: () => void }) {
  const blank = {
    tenantId: '',
    channel: 'phone',
    name: '',
    email: '',
    phone: '',
    subject: '',
    body: '',
    category: 'how_to',
    priority: 'P3',
  };
  const [f, setF] = useState(blank);
  const [error, setError] = useState<string | null>(null);
  const set = (k: keyof typeof blank) => ({
    value: f[k],
    onChange: (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value }),
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    cp('/v1/support/tickets', {
      body: {
        tenantId: f.tenantId.trim() || null,
        channel: f.channel,
        requester: { name: f.name, email: f.email.trim() || null, phone: f.phone.trim() || null },
        subject: f.subject,
        body: f.body,
        category: f.category,
        priority: f.priority,
      },
    })
      .then(() => {
        setF(blank);
        onCreated();
      })
      .catch((err: unknown) => setError(describeError(err)));
  };
  return (
    <Card title={t('admin.support.new')}>
      {error && <Alert tone="error">{error}</Alert>}
      <form
        onSubmit={submit}
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
          gap: '0 16px',
        }}
      >
        <TextField
          label={t('admin.support.tenantId')}
          hint={t('admin.support.tenantId.hint')}
          {...set('tenantId')}
        />
        <SelectField
          label={t('admin.support.channelLabel')}
          {...set('channel')}
          options={(['phone', 'staff', 'email', 'whatsapp'] as const).map((c) => ({
            value: c,
            label: t(`admin.support.channel.${c}` as MessageKey),
          }))}
        />
        <TextField
          label={t('admin.support.requesterName')}
          required
          maxLength={200}
          {...set('name')}
        />
        <TextField label={t('admin.support.requesterEmail')} type="email" {...set('email')} />
        <TextField label={t('admin.support.requesterPhone')} type="tel" {...set('phone')} />
        <SelectField
          label={t('admin.support.category')}
          {...set('category')}
          options={CATEGORIES.map((c) => ({ value: c, label: categoryLabel(c) }))}
        />
        <SelectField
          label={t('admin.support.priority')}
          {...set('priority')}
          options={PRIORITIES.map((p) => ({ value: p, label: p }))}
        />
        <TextField
          label={t('admin.support.subject')}
          required
          maxLength={200}
          {...set('subject')}
        />
        <label style={{ gridColumn: '1 / -1', display: 'block', marginBottom: 16 }}>
          {t('admin.support.body')}
          <textarea
            required
            rows={5}
            maxLength={20000}
            style={{ display: 'block', width: '100%' }}
            {...set('body')}
          />
        </label>
        <div>
          <Button type="submit" disabled={!f.name.trim() || !f.subject.trim() || !f.body.trim()}>
            {t('admin.support.create')}
          </Button>
        </div>
      </form>
    </Card>
  );
}

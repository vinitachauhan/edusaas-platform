'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { type MessageKey, t } from '@edusaas/i18n';
import { Alert, Button, Card, SelectField, TextField } from '@edusaas/ui';
import { cp } from '../../../lib/api';
import { describeError } from '../../../lib/errors';
import { when } from '../../../lib/staff';
import { CATEGORIES, type Meta, PRIORITIES, categoryLabel, statusLabel } from '../desk-view';

interface Attachment {
  key: string;
  name: string;
  size: number;
  contentType: string;
}

interface Ticket {
  id: string;
  number: string;
  subject: string;
  status: string;
  priority: string;
  category: string;
  channel: string;
  queue_key: string;
  tenant_id: string | null;
  tenant_name: string | null;
  plan_key: string | null;
  country: string | null;
  tenant_timezone: string;
  requester_name: string;
  requester_email: string | null;
  requester_phone: string | null;
  requester_roles: string[];
  assignee_staff_id: string | null;
  assigneeName: string | null;
  first_response_due_at: string | null;
  first_response_breached_at: string | null;
  first_responded_at: string | null;
  resolution_due_at: string | null;
  resolution_breached_at: string | null;
  sla_paused_at: string | null;
  csat_score: number | null;
  csat_comment: string | null;
  created_at: string;
}

interface Detail {
  ticket: Ticket;
  messages: Array<{
    id: string;
    kind: 'requester' | 'reply' | 'note';
    author_name: string;
    body: string;
    channel: string;
    attachments: Attachment[];
    created_at: string;
  }>;
  events: Array<{
    id: string;
    kind: string;
    from_value: string | null;
    to_value: string | null;
    actor_name: string | null;
    at: string;
  }>;
  issues: Array<{
    id: string;
    tracker: string;
    key: string;
    url: string;
    title: string;
    status: string;
    status_category: string;
    synced_at: string;
  }>;
  impersonations: Array<{ id: string; status: string; created_at: string }>;
}

const OPEN_ONES = ['new', 'open', 'pending_tenant', 'escalated'];

/** One ticket: the thread, reply and notes, triage fields, escalation, tenant context. */
export function TicketView() {
  const id = useSearchParams().get('id') ?? '';
  const [d, setD] = useState<Detail | null>(null);
  const [meta, setMeta] = useState<Meta | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(
    () =>
      cp<Detail>(`/v1/support/tickets/${id}`)
        .then(setD)
        .catch((e: unknown) => setError(describeError(e))),
    [id],
  );
  useEffect(() => {
    void load();
    cp<Meta>('/v1/support/meta')
      .then(setMeta)
      .catch(() => undefined);
  }, [load]);

  /** Runs an action, then reloads; errors show at the top. */
  const act = (path: string, body: unknown, done?: string) =>
    cp(`/v1/support/tickets/${id}/${path}`, { body })
      .then(() => {
        setError(null);
        setNotice(done ?? null);
        return load();
      })
      .catch((e: unknown) => {
        setError(describeError(e));
        throw e;
      });

  if (!d) return error ? <Alert tone="error">{error}</Alert> : <p>{t('common.loading')}</p>;
  const tk = d.ticket;
  const closed = !OPEN_ONES.includes(tk.status);

  return (
    <>
      <p>
        <Link href="/support">{t('admin.support.back')}</Link>
      </p>
      {error && <Alert tone="error">{error}</Alert>}
      {notice && <Alert tone="success">{notice}</Alert>}
      <h2 style={{ marginTop: 0 }}>
        {tk.number} · {tk.subject}
      </h2>
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'minmax(0, 2fr) minmax(280px, 1fr)',
          gap: 24,
          alignItems: 'start',
        }}
      >
        <div>
          <Thread ticketId={id} messages={d.messages} onError={setError} />
          {!closed || tk.status === 'resolved' ? (
            <Composer meta={meta} ticket={tk} act={act} />
          ) : null}
          <Issues
            d={d}
            act={act}
            reload={load}
            onError={setError}
            tracker={meta?.tracker ?? null}
          />
          <Card title={t('admin.support.history')}>
            <ol style={{ paddingLeft: 20, margin: 0 }}>
              {d.events.map((e) => (
                <li key={e.id}>
                  {when(e.at)} · {e.actor_name ?? t('admin.support.system')} · {e.kind}
                  {e.from_value || e.to_value
                    ? ` (${e.from_value ?? '—'} → ${e.to_value ?? '—'})`
                    : ''}
                </li>
              ))}
            </ol>
          </Card>
        </div>
        <div>
          <Triage meta={meta} ticket={tk} act={act} />
          <Card title={t('admin.support.sla')}>
            <dl style={{ margin: 0 }}>
              <dt>{t('admin.support.firstResponseDue')}</dt>
              <dd>
                {tk.first_responded_at
                  ? t('admin.support.respondedAt', { at: when(tk.first_responded_at) })
                  : when(tk.first_response_due_at)}
                {tk.first_response_breached_at && <strong> · {t('admin.support.breached')}</strong>}
              </dd>
              <dt>{t('admin.support.resolutionDue')}</dt>
              <dd>
                {when(tk.resolution_due_at)}
                {tk.resolution_breached_at && <strong> · {t('admin.support.breached')}</strong>}
              </dd>
              {tk.sla_paused_at && (
                <>
                  <dt>{t('admin.support.paused')}</dt>
                  <dd>{t('admin.support.pausedSince', { at: when(tk.sla_paused_at) })}</dd>
                </>
              )}
              <dt>{t('admin.support.timezone')}</dt>
              <dd>{tk.tenant_timezone}</dd>
              {tk.csat_score != null && (
                <>
                  <dt>{t('admin.support.csat')}</dt>
                  <dd>
                    {tk.csat_score}/5{tk.csat_comment ? ` · ${tk.csat_comment}` : ''}
                  </dd>
                </>
              )}
            </dl>
          </Card>
          <Card title={t('admin.support.requester')}>
            <p style={{ margin: 0 }}>
              {tk.requester_name}
              {tk.requester_roles.length > 0 && ` (${tk.requester_roles.join(', ')})`}
              <br />
              {tk.requester_email ?? ''} {tk.requester_phone ?? ''}
              <br />
              {t(`admin.support.channel.${tk.channel}` as MessageKey)}
            </p>
          </Card>
          {tk.tenant_id ? (
            <Context tenantId={tk.tenant_id} currentId={tk.id} />
          ) : (
            <LinkTenant act={act} />
          )}
        </div>
      </div>
    </>
  );
}

function Thread({
  ticketId,
  messages,
  onError,
}: {
  ticketId: string;
  messages: Detail['messages'];
  onError: (e: string) => void;
}) {
  const open = (a: Attachment) =>
    cp<{ url: string }>(`/v1/support/tickets/${ticketId}/attachments/url`, { body: { key: a.key } })
      .then((r) => window.open(r.url, '_blank', 'noopener'))
      .catch((e: unknown) => onError(describeError(e)));
  return (
    <section aria-label={t('admin.support.thread')}>
      {messages.map((m) => (
        <article
          key={m.id}
          style={{
            border: '1px solid var(--eds-color-border)',
            borderLeft: `4px solid ${m.kind === 'note' ? 'var(--eds-color-warning)' : m.kind === 'reply' ? 'var(--eds-color-primary)' : 'var(--eds-color-border)'}`,
            borderRadius: 8,
            padding: 12,
            marginBottom: 12,
            background:
              m.kind === 'note' ? 'var(--eds-color-surface-muted, transparent)' : undefined,
          }}
        >
          <header style={{ fontSize: 14, marginBottom: 8 }}>
            <strong>{m.author_name}</strong> · {t(`admin.support.kind.${m.kind}` as MessageKey)} ·{' '}
            {when(m.created_at)}
          </header>
          <div style={{ whiteSpace: 'pre-wrap' }}>{m.body}</div>
          {m.attachments.length > 0 && (
            <ul style={{ marginBottom: 0 }}>
              {m.attachments.map((a) => (
                <li key={a.key}>
                  <button
                    type="button"
                    style={{
                      background: 'none',
                      border: 'none',
                      padding: 0,
                      color: 'var(--eds-color-primary)',
                      textDecoration: 'underline',
                      cursor: 'pointer',
                    }}
                    onClick={() => void open(a)}
                  >
                    {a.name}
                  </button>{' '}
                  ({Math.ceil(a.size / 1024)} KB)
                </li>
              ))}
            </ul>
          )}
        </article>
      ))}
    </section>
  );
}

type Act = (path: string, body: unknown, done?: string) => Promise<unknown>;

function Composer({ meta, ticket, act }: { meta: Meta | null; ticket: Ticket; act: Act }) {
  const [body, setBody] = useState('');
  const [mode, setMode] = useState<'reply' | 'note'>('reply');
  const [then, setThen] = useState<'' | 'open' | 'pending_tenant' | 'resolved'>('pending_tenant');
  const [busy, setBusy] = useState(false);
  const canned = (meta?.canned ?? []).filter(
    (c) => !c.queue_key || c.queue_key === ticket.queue_key,
  );

  const insert = (cannedId: string) => {
    if (!cannedId) return;
    void cp<{ body: string }>(`/v1/support/tickets/${ticket.id}/canned/${cannedId}`).then((r) =>
      setBody((b) => (b ? `${b}\n\n${r.body}` : r.body)),
    );
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    const p =
      mode === 'note'
        ? act('note', { body }, t('admin.support.noteAdded'))
        : act('reply', { body, ...(then ? { status: then } : {}) }, t('admin.support.replySent'));
    p.then(() => setBody(''))
      .catch(() => undefined)
      .finally(() => setBusy(false));
  };

  return (
    <Card title={t('admin.support.respond')}>
      <form onSubmit={submit}>
        <fieldset style={{ border: 'none', padding: 0, display: 'flex', gap: 16 }}>
          <legend className="eds-sr-only">{t('admin.support.respond')}</legend>
          <label>
            <input
              type="radio"
              name="mode"
              checked={mode === 'reply'}
              onChange={() => setMode('reply')}
            />{' '}
            {t('admin.support.reply')}
          </label>
          <label>
            <input
              type="radio"
              name="mode"
              checked={mode === 'note'}
              onChange={() => setMode('note')}
            />{' '}
            {t('admin.support.note')}
          </label>
        </fieldset>
        {mode === 'reply' && canned.length > 0 && (
          <SelectField
            label={t('admin.support.canned')}
            value=""
            onChange={(e) => insert(e.target.value)}
            options={[
              { value: '', label: t('admin.support.cannedPick') },
              ...canned.map((c) => ({ value: c.id, label: c.title })),
            ]}
          />
        )}
        <label style={{ display: 'block', marginBottom: 16 }}>
          {mode === 'note' ? t('admin.support.noteHint') : t('admin.support.replyHint')}
          <textarea
            required
            rows={6}
            maxLength={20000}
            value={body}
            onChange={(e) => setBody(e.target.value)}
            style={{ display: 'block', width: '100%' }}
          />
        </label>
        {mode === 'reply' && (
          <SelectField
            label={t('admin.support.then')}
            value={then}
            onChange={(e) => setThen(e.target.value as typeof then)}
            options={[
              { value: 'pending_tenant', label: t('admin.support.then.pending') },
              { value: 'open', label: t('admin.support.then.open') },
              { value: 'resolved', label: t('admin.support.then.resolved') },
              { value: '', label: t('admin.support.then.keep') },
            ]}
          />
        )}
        <Button type="submit" disabled={busy || !body.trim()}>
          {mode === 'note' ? t('admin.support.addNote') : t('admin.support.send')}
        </Button>
      </form>
    </Card>
  );
}

function Triage({ meta, ticket, act }: { meta: Meta | null; ticket: Ticket; act: Act }) {
  const quiet = () => undefined;
  return (
    <Card title={t('admin.support.triage')}>
      <SelectField
        label={t('admin.support.statusLabel')}
        value={ticket.status}
        onChange={(e) => void act('status', { status: e.target.value }).catch(quiet)}
        options={[
          ...(['new', 'escalated'].includes(ticket.status)
            ? [{ value: ticket.status, label: statusLabel(ticket.status) }]
            : []),
          ...(['open', 'pending_tenant', 'resolved', 'closed'] as const).map((s) => ({
            value: s,
            label: statusLabel(s),
          })),
        ]}
      />
      <SelectField
        label={t('admin.support.priority')}
        value={ticket.priority}
        onChange={(e) => void act('priority', { priority: e.target.value }).catch(quiet)}
        options={PRIORITIES.map((p) => ({
          value: p,
          label: t(`admin.support.priority.${p}` as MessageKey),
        }))}
      />
      <SelectField
        label={t('admin.support.category')}
        value={ticket.category}
        onChange={(e) => void act('category', { category: e.target.value }).catch(quiet)}
        options={CATEGORIES.map((c) => ({ value: c, label: categoryLabel(c) }))}
      />
      <SelectField
        label={t('admin.support.queue')}
        value={ticket.queue_key}
        onChange={(e) => void act('queue', { queue: e.target.value }).catch(quiet)}
        options={(
          meta?.queues ?? [
            { key: ticket.queue_key, name: ticket.queue_key, tier: '', active: true },
          ]
        )
          .filter((q) => q.active || q.key === ticket.queue_key)
          .map((q) => ({ value: q.key, label: `${q.name} (${q.tier})` }))}
      />
      <SelectField
        label={t('admin.support.assignee')}
        value={ticket.assignee_staff_id ?? ''}
        onChange={(e) => void act('assign', { assignee: e.target.value || null }).catch(quiet)}
        options={[
          { value: '', label: t('admin.support.unassigned') },
          ...(
            meta?.agents ??
            (ticket.assignee_staff_id
              ? [{ id: ticket.assignee_staff_id, display_name: ticket.assigneeName ?? '' }]
              : [])
          ).map((a) => ({
            value: a.id,
            label: a.display_name,
          })),
        ]}
      />
    </Card>
  );
}

const ISSUE_STATES = ['todo', 'in_progress', 'done', 'cancelled'] as const;

function Issues({
  d,
  act,
  reload,
  onError,
  tracker,
}: {
  d: Detail;
  act: Act;
  reload: () => Promise<unknown>;
  onError: (e: string) => void;
  tracker: string | null;
}) {
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState(d.ticket.subject);
  const [summary, setSummary] = useState('');
  const escalate = (e: FormEvent) => {
    e.preventDefault();
    act('escalate', { title, summary }, t('admin.support.escalated'))
      .then(() => setOpen(false))
      .catch(() => undefined);
  };
  const simulate = (linkId: string, category: string) =>
    cp(`/v1/support/issues/${linkId}/simulate`, { body: { category } })
      .then(reload)
      .catch((e: unknown) => onError(describeError(e)));

  return (
    <Card title={t('admin.support.issues')}>
      {d.issues.length === 0 ? (
        <p>{t('admin.support.issues.none')}</p>
      ) : (
        <ul style={{ paddingLeft: 20 }}>
          {d.issues.map((i) => (
            <li key={i.id}>
              {i.tracker === 'simulated' ? (
                <strong>{i.key}</strong>
              ) : (
                <a href={i.url} target="_blank" rel="noopener noreferrer">
                  {i.key}
                </a>
              )}{' '}
              {i.title} · <strong>{i.status}</strong> (
              {t(`admin.support.issue.${i.status_category}` as MessageKey)}) ·{' '}
              {t('admin.support.issues.synced', { at: when(i.synced_at) })}
              {i.tracker === 'simulated' && (
                <SelectField
                  label={t('admin.support.issues.simulate')}
                  value={i.status_category}
                  onChange={(e) => void simulate(i.id, e.target.value)}
                  options={ISSUE_STATES.map((s) => ({
                    value: s,
                    label: t(`admin.support.issue.${s}` as MessageKey),
                  }))}
                />
              )}
            </li>
          ))}
        </ul>
      )}
      <p style={{ fontSize: 14 }}>
        {tracker
          ? t('admin.support.issues.tracker', { tracker })
          : t('admin.support.issues.noTracker')}
      </p>
      {!open ? (
        <Button
          variant="secondary"
          onClick={() => setOpen(true)}
          disabled={['resolved', 'closed'].includes(d.ticket.status)}
        >
          {t('admin.support.escalate')}
        </Button>
      ) : (
        <form onSubmit={escalate}>
          <TextField
            label={t('admin.support.issueTitle')}
            required
            maxLength={200}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
          <label style={{ display: 'block', marginBottom: 16 }}>
            {t('admin.support.issueSummary')}
            <span style={{ display: 'block', fontSize: 14, color: 'var(--eds-color-text-muted)' }}>
              {t('admin.support.issueSummary.hint')}
            </span>
            <textarea
              required
              rows={6}
              maxLength={10000}
              value={summary}
              onChange={(e) => setSummary(e.target.value)}
              style={{ display: 'block', width: '100%' }}
            />
          </label>
          <div style={{ display: 'flex', gap: 8 }}>
            <Button type="submit" disabled={!title.trim() || !summary.trim()}>
              {t('admin.support.escalate')}
            </Button>
            <Button variant="secondary" onClick={() => setOpen(false)}>
              {t('common.cancel')}
            </Button>
          </div>
        </form>
      )}
    </Card>
  );
}

interface ContextData {
  tenant: {
    id: string;
    name: string;
    subdomain: string;
    region: string;
    country: string;
    orgType: string;
    status: string;
    planKey: string | null;
    subscriptionState: string | null;
    isDemo: boolean;
  };
  people: {
    timezone: string;
    members: number;
    staff: number;
    owner: { name: string } | null;
  } | null;
  billing: {
    state: string;
    planName: string | null;
    cycle: string | null;
    currentPeriodEnd: string | null;
    trialEndsAt: string | null;
    overPlanCap: boolean;
    openInvoice: unknown;
  } | null;
  errors: {
    configured: boolean;
    issues: Array<{
      id: string;
      title: string;
      level: string;
      count: string | number;
      lastSeen: string;
      permalink: string;
    }> | null;
  };
  tickets: Array<{
    id: string;
    number: string;
    subject: string;
    status: string;
    priority: string;
    created_at: string;
  }>;
  openDataRequests: Array<{ id: string; kind: string; status: string; created_at: string }>;
}

/** The tenant context panel (ADR 0006 §5): plan, people, billing, recent errors, other tickets. */
function Context({ tenantId, currentId }: { tenantId: string; currentId: string }) {
  const [c, setC] = useState<ContextData | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    cp<ContextData>(`/v1/support/context/${tenantId}`)
      .then(setC)
      .catch((e: unknown) => setError(describeError(e)));
  }, [tenantId]);
  if (error) return <Alert tone="error">{error}</Alert>;
  if (!c) return <p>{t('common.loading')}</p>;
  const others = c.tickets.filter((x) => x.id !== currentId);
  return (
    <Card title={t('admin.support.context')}>
      <p style={{ marginTop: 0 }}>
        <Link href={`/tenants/view?id=${c.tenant.id}`}>{c.tenant.name}</Link> ({c.tenant.subdomain})
        <br />
        {c.tenant.region.toUpperCase()} · {c.tenant.country} · {c.tenant.orgType} ·{' '}
        {c.tenant.status}
        {c.tenant.isDemo && ` · ${t('admin.support.demo')}`}
      </p>
      <h3 style={{ fontSize: 16 }}>{t('admin.support.ctx.plan')}</h3>
      <p>
        {c.billing
          ? `${c.billing.planName ?? c.tenant.planKey ?? '—'} · ${c.billing.state}${c.billing.cycle ? ` · ${c.billing.cycle}` : ''}`
          : (c.tenant.planKey ?? '—')}
        {c.billing?.trialEndsAt && (
          <>
            <br />
            {t('admin.support.ctx.trialEnds', { at: when(c.billing.trialEndsAt) })}
          </>
        )}
        {c.billing?.overPlanCap && (
          <>
            <br />
            <strong>{t('admin.support.ctx.overCap')}</strong>
          </>
        )}
        {c.billing?.openInvoice ? (
          <>
            <br />
            <strong>{t('admin.support.ctx.openInvoice')}</strong>
          </>
        ) : null}
      </p>
      <h3 style={{ fontSize: 16 }}>{t('admin.support.ctx.people')}</h3>
      {c.people ? (
        <p>
          {t('admin.support.ctx.counts', { members: c.people.members, staff: c.people.staff })}
          <br />
          {t('admin.support.ctx.owner', { name: c.people.owner?.name ?? '—' })} ·{' '}
          {c.people.timezone}
        </p>
      ) : (
        <p>{t('admin.support.ctx.unavailable')}</p>
      )}
      <h3 style={{ fontSize: 16 }}>{t('admin.support.ctx.errors')}</h3>
      {!c.errors.configured ? (
        <p>{t('admin.support.ctx.sentryOff')}</p>
      ) : !c.errors.issues ? (
        <p>{t('admin.support.ctx.unavailable')}</p>
      ) : c.errors.issues.length === 0 ? (
        <p>{t('admin.support.ctx.noErrors')}</p>
      ) : (
        <ul style={{ paddingLeft: 20 }}>
          {c.errors.issues.map((i) => (
            <li key={i.id}>
              <a href={i.permalink} target="_blank" rel="noopener noreferrer">
                {i.title}
              </a>{' '}
              · {i.level} · ×{i.count} · {when(i.lastSeen)}
            </li>
          ))}
        </ul>
      )}
      <h3 style={{ fontSize: 16 }}>{t('admin.support.ctx.otherTickets')}</h3>
      {others.length === 0 ? (
        <p>{t('admin.support.none')}</p>
      ) : (
        <ul style={{ paddingLeft: 20 }}>
          {others.map((x) => (
            <li key={x.id}>
              <Link href={`/support/ticket?id=${x.id}`}>{x.number}</Link> {x.subject} ·{' '}
              {statusLabel(x.status)}
            </li>
          ))}
        </ul>
      )}
      {c.openDataRequests.length > 0 && (
        <>
          <h3 style={{ fontSize: 16 }}>{t('admin.support.ctx.dataRequests')}</h3>
          <ul style={{ paddingLeft: 20 }}>
            {c.openDataRequests.map((r) => (
              <li key={r.id}>
                <Link href={`/data-requests/view?id=${r.id}`}>
                  {t(`admin.data.kind.${r.kind}` as MessageKey)}
                </Link>{' '}
                · {t(`admin.data.status.${r.status}` as MessageKey)}
              </li>
            ))}
          </ul>
        </>
      )}
    </Card>
  );
}

function LinkTenant({ act }: { act: Act }) {
  const [tenantId, setTenantId] = useState('');
  return (
    <Card title={t('admin.support.linkTenant')}>
      <p style={{ marginTop: 0 }}>{t('admin.support.linkTenant.hint')}</p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void act('tenant', { tenantId: tenantId.trim() }).catch(() => undefined);
        }}
      >
        <TextField
          label={t('admin.support.tenantId')}
          required
          value={tenantId}
          onChange={(e) => setTenantId(e.target.value)}
        />
        <Button type="submit">{t('admin.support.link')}</Button>
      </form>
    </Card>
  );
}

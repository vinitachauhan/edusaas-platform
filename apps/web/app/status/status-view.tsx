'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { type MessageKey, t } from '@edusaas/i18n';
import { Alert, Card, PageShell } from '@edusaas/ui';
import { describeError } from '../../lib/errors';
import { publicApi } from '../../lib/use-tenant';

interface IncidentView {
  id: string;
  kind: 'incident' | 'maintenance';
  title: string;
  status: string;
  impact: string;
  components: string[];
  scheduledStart: string | null;
  scheduledEnd: string | null;
  startedAt: string;
  resolvedAt: string | null;
  updates: Array<{ status: string; body: string; at: string }>;
}
interface Summary {
  generatedAt: string;
  overall: string;
  components: Array<{
    key: string;
    name: string;
    description: string;
    region: string | null;
    status: string;
  }>;
  active: IncidentView[];
  scheduled: IncidentView[];
  history: IncidentView[];
}

const tone = (s: string) =>
  s === 'operational'
    ? 'success'
    : s === 'under_maintenance' || s === 'degraded'
      ? 'warning'
      : 'error';
const at = (v: string | null) => (v ? new Date(v).toLocaleString() : '');

function Incident({ i, names }: { i: IncidentView; names: Map<string, string> }) {
  return (
    <article
      style={{ borderTop: '1px solid var(--eds-color-border)', paddingTop: 12, marginTop: 12 }}
    >
      <h3 style={{ fontSize: 17, margin: '0 0 4px' }}>{i.title}</h3>
      <p style={{ margin: '0 0 8px', fontSize: 14 }}>
        {i.components.map((c) => names.get(c) ?? c).join(', ')}
        {i.scheduledStart && ` · ${at(i.scheduledStart)} – ${at(i.scheduledEnd)}`}
      </p>
      <ol style={{ paddingLeft: 20, margin: 0 }}>
        {i.updates.map((u, n) => (
          <li key={n}>
            <strong>{t(`status.state.${u.status}` as MessageKey)}</strong> · {at(u.at)}
            <div style={{ whiteSpace: 'pre-wrap' }}>{u.body}</div>
          </li>
        ))}
      </ol>
    </article>
  );
}

/** The public status page (ADR 0006 §9): no sign-in, refreshed every minute. */
export function StatusView() {
  const [s, setS] = useState<Summary | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const load = () =>
      publicApi<Summary>('/v1/public/status')
        .then((x) => {
          setS(x);
          setError(null);
        })
        .catch((e: unknown) => setError(describeError(e)));
    void load();
    const timer = setInterval(() => void load(), 60_000);
    return () => clearInterval(timer);
  }, []);
  const names = new Map((s?.components ?? []).map((c) => [c.key, c.name]));

  return (
    <PageShell title={t('status.title')}>
      <h1 style={{ fontSize: 26 }}>{t('status.title')}</h1>
      {error && <Alert tone="error">{t('status.unreachable')}</Alert>}
      {!s && !error && <p>{t('common.loading')}</p>}
      {s && (
        <>
          <Alert tone={tone(s.overall)}>
            <strong>{t(`status.overall.${s.overall}` as MessageKey)}</strong>
          </Alert>
          {s.active.length > 0 && (
            <Card title={t('status.active')}>
              {s.active.map((i) => (
                <Incident key={i.id} i={i} names={names} />
              ))}
            </Card>
          )}
          <Card title={t('status.components')}>
            <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
              {s.components.map((c) => (
                <li
                  key={c.key}
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    gap: 16,
                    padding: '8px 0',
                    borderBottom: '1px solid var(--eds-color-border)',
                  }}
                >
                  <span>
                    {c.name}
                    {c.region && ` (${c.region.toUpperCase()})`}
                    {c.description && (
                      <small style={{ display: 'block', color: 'var(--eds-color-text-muted)' }}>
                        {c.description}
                      </small>
                    )}
                  </span>
                  <strong>{t(`status.component.${c.status}` as MessageKey)}</strong>
                </li>
              ))}
            </ul>
          </Card>
          {s.scheduled.length > 0 && (
            <Card title={t('status.scheduled')}>
              {s.scheduled.map((i) => (
                <Incident key={i.id} i={i} names={names} />
              ))}
            </Card>
          )}
          <Card title={t('status.history')}>
            {s.history.length === 0 ? (
              <p>{t('status.noHistory')}</p>
            ) : (
              s.history.map((i) => <Incident key={i.id} i={i} names={names} />)
            )}
          </Card>
          <p style={{ fontSize: 14, color: 'var(--eds-color-text-muted)' }}>
            {t('status.updatedAt', { at: at(s.generatedAt) })}
          </p>
          <Link href="/help">{t('status.help')}</Link>
        </>
      )}
    </PageShell>
  );
}

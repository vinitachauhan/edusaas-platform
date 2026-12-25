'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { use, useEffect, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Card, PageShell } from '@edusaas/ui';
import { clock } from '../../../lib/hr';
import {
  followTrip,
  type LiveEvent,
  type LiveSnapshot,
  progressAlong,
} from '../../../lib/transport';
import { useTenant } from '../../../lib/use-tenant';
import { directionLabel } from '../transport-view';

/** Folds one live event into the snapshot the page shows. */
function apply(s: LiveSnapshot | null, e: LiveEvent): LiveSnapshot | null {
  if (e.type === 'snapshot') return e.snapshot;
  if (!s) return s;
  if (e.type === 'position')
    return {
      ...s,
      trip: {
        ...s.trip,
        position: {
          latitude: e.latitude,
          longitude: e.longitude,
          speedKmh: e.speedKmh,
          heading: e.heading,
          at: e.recordedAt,
        },
      },
    };
  if (e.type === 'stop')
    return {
      ...s,
      stops: s.stops.map((x) =>
        x.id === e.stopId ? { ...x, [e.kind === 'arrived' ? 'arrivedAt' : 'departedAt']: e.at } : x,
      ),
    };
  return {
    ...s,
    trip: { ...s.trip, status: e.status, endedAt: e.status === 'running' ? null : e.at },
  };
}

/**
 * The bus on its route, live (ADR 0014 section 2). A schematic, not a map: stops in
 * order on a line and the bus between the last stop it reached and the next. No map
 * tiles leave the page, so no third party learns where the children are.
 */
export function LiveView() {
  use(browser('Transport belongs to the organisation open in this tab.'));
  const tripId = useSearchParams().get('trip');
  const { tenant, error: tenantError } = useTenant();
  const [snap, setSnap] = useState<LiveSnapshot | null>(null);
  const [mode, setMode] = useState<'connecting' | 'live' | 'polling' | 'ended'>('connecting');
  const [said, setSaid] = useState<{ stopId: string; at: string } | { status: string } | null>(
    null,
  );

  useEffect(() => {
    if (!tenant || !tripId) return;
    return followTrip(
      tenant,
      tripId,
      (e) => {
        setSnap((s) => apply(s, e));
        if (e.type === 'stop' && e.kind === 'arrived') setSaid({ stopId: e.stopId, at: e.at });
        if (e.type === 'status' && e.status !== 'running') setSaid({ status: e.status });
      },
      setMode,
    );
  }, [tenant, tripId]);

  if (!tenant) return null;
  const at = snap ? progressAlong(snap.stops, snap.trip.position) : null;
  const n = snap?.stops.length ?? 0;
  const W = 600;
  const pad = 24;
  const x = (i: number) => (n <= 1 ? W / 2 : pad + (i * (W - 2 * pad)) / (n - 1));
  const lastReached = snap ? snap.stops.reduce((a, s, i) => (s.arrivedAt ? i : a), -1) : -1;
  const next = snap && snap.trip.status === 'running' ? snap.stops[lastReached + 1] : undefined;
  const announcement = !said
    ? ''
    : 'status' in said
      ? t(`tr.ts.${said.status}` as 'tr.ts.completed')
      : t('tr.reached', {
          stop: snap?.stops.find((s) => s.id === said.stopId)?.name ?? '',
          time: clock(said.at),
        });

  return (
    <PageShell title={t('tr.liveTitle')}>
      <p>
        <Link href="/transport">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>
        {snap ? `${snap.route.name} · ${directionLabel(snap.trip.direction)}` : t('tr.liveTitle')}
      </h1>
      {tenantError && <Alert tone="error">{tenantError}</Alert>}
      {!tripId && <Alert tone="error">{t('common.notFound')}</Alert>}
      <p aria-live="polite" role="status" className="eds-sr-only">
        {announcement}
      </p>
      <p>
        <strong>{t(`tr.mode.${mode}` as 'tr.mode.live')}</strong>
        {snap?.trip.position && ` · ${t('tr.lastFix', { time: clock(snap.trip.position.at) })}`}
        {snap?.trip.position?.speedKmh != null &&
          ` · ${t('tr.speed', { speed: Math.round(snap.trip.position.speedKmh) })}`}
      </p>

      {snap && (
        <Card
          title={
            next
              ? t('tr.nextStop', { stop: next.name })
              : t(`tr.ts.${snap.trip.status}` as 'tr.ts.running')
          }
        >
          <svg
            viewBox={`0 0 ${W} 80`}
            width="100%"
            role="img"
            aria-label={
              next
                ? t('tr.schematicLabel', { reached: lastReached + 1, total: n, next: next.name })
                : t('tr.schematicDone', { total: n })
            }
            style={{ maxWidth: W, display: 'block' }}
          >
            <line
              x1={x(0)}
              x2={x(Math.max(0, n - 1))}
              y1={40}
              y2={40}
              stroke="currentColor"
              strokeWidth={3}
            />
            {snap.stops.map((s, i) => (
              <circle
                key={s.id}
                cx={x(i)}
                cy={40}
                r={9}
                fill={s.arrivedAt ? 'currentColor' : 'var(--eds-color-surface, #fff)'}
                stroke="currentColor"
                strokeWidth={3}
              />
            ))}
            {at !== null && snap.trip.status === 'running' && (
              <g
                transform={`translate(${n <= 1 ? W / 2 : pad + (at * (W - 2 * pad)) / (n - 1)}, 14)`}
              >
                <rect
                  x={-14}
                  y={-10}
                  width={28}
                  height={18}
                  rx={4}
                  fill="var(--eds-color-primary, #1d4ed8)"
                />
                <circle cx={-7} cy={9} r={3} fill="var(--eds-color-text, #111)" />
                <circle cx={7} cy={9} r={3} fill="var(--eds-color-text, #111)" />
              </g>
            )}
          </svg>
          <ol style={{ paddingLeft: 20 }}>
            {snap.stops.map((s, i) => (
              <li key={s.id} aria-current={next?.id === s.id ? 'step' : undefined}>
                <strong>{s.name}</strong>
                {' · '}
                {s.arrivedAt
                  ? t('tr.arrivedAt', { time: clock(s.arrivedAt) })
                  : next?.id === s.id
                    ? t('tr.next')
                    : i > lastReached
                      ? ((snap.trip.direction === 'pickup' ? s.pickupTime : s.dropTime) ??
                        t('tr.later'))
                      : t('tr.passed')}
              </li>
            ))}
          </ol>
        </Card>
      )}
    </PageShell>
  );
}

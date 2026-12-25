'use client';

import Link from 'next/link';
import { use, useEffect, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell } from '@edusaas/ui';
import { ApiError } from '@edusaas/web-client';
import { clock } from '../../../lib/hr';
import { useAction, useResource } from '../../../lib/org';
import { type CurrentTenant, regionApi } from '../../../lib/tenant';
import {
  type QueuedFix,
  queuedFixes,
  type RouteDetail,
  type RouteSummary,
  setQueuedFixes,
  type Trip,
} from '../../../lib/transport';
import { useTenant } from '../../../lib/use-tenant';
import { directionLabel } from '../transport-view';

const SEND_EVERY_MS = 5_000;
let sending = false;

/**
 * Sends the oldest queued fixes (up to 100) for a trip. Returns how many are still
 * waiting and whether a batch went up. No signal or a busy server keeps them queued;
 * a refusal that retrying cannot fix (bad fix, trip no longer running) drops them.
 */
async function flushFixes(tenant: CurrentTenant, tripId: string) {
  const pending = queuedFixes(tripId);
  if (sending || !pending.length) return { left: pending.length, sent: false };
  sending = true;
  const batch = pending.slice(0, 100);
  let sent = false;
  try {
    await regionApi(tenant, '/v1/transport/positions', {
      method: 'POST',
      body: { tripId, fixes: batch },
    });
    setQueuedFixes(tripId, queuedFixes(tripId).slice(batch.length));
    sent = true;
  } catch (e) {
    if (
      e instanceof ApiError &&
      e.status >= 400 &&
      e.status < 500 &&
      e.status !== 429 &&
      e.status !== 401
    )
      setQueuedFixes(tripId, e.status === 409 ? [] : queuedFixes(tripId).slice(batch.length));
  } finally {
    sending = false;
  }
  return { left: queuedFixes(tripId).length, sent };
}

/**
 * The driver app (ADR 0014 section 2). While a trip runs it follows the phone's
 * position and posts fixes every few seconds; fixes taken without a signal wait in
 * this browser and go up, in order, when the signal returns. Location is shared only
 * between Start and End.
 */
export function DriveView() {
  use(browser('The driver app belongs to the organisation open in this tab.'));
  const { tenant, info, can, hasModule, error: tenantError } = useTenant();
  const allowed = !!info && can('transport.track') && hasModule('transport');
  const drive = useResource<{ routes: (RouteSummary & { today: Trip[] })[] }>(
    tenant,
    allowed ? '/v1/transport/drive' : null,
  );
  const { notice, error, busy, run, setError } = useAction();
  const running = drive.data?.routes
    .flatMap((r) => r.today.map((trip) => ({ route: r, trip })))
    .find((x) => x.trip.status === 'running');
  const tripId = running?.trip.id ?? null;
  const detail = useResource<RouteDetail>(
    tenant,
    running ? `/v1/transport/routes/${running.route.id}` : null,
  );
  const [queued, setQueued] = useState(0);
  const [lastSent, setLastSent] = useState<string | null>(null);
  const [gpsState, setGps] = useState<'waiting' | 'on' | 'denied'>('waiting');
  const gps = tripId ? gpsState : 'off';
  const [marked, setMarked] = useState<Record<string, string>>({});

  // Follow the phone's position while a trip runs.
  useEffect(() => {
    if (!tenant || !tripId || typeof navigator === 'undefined' || !navigator.geolocation) return;
    const flush = () =>
      void flushFixes(tenant, tripId).then(({ left, sent }) => {
        setQueued(left);
        if (sent) setLastSent(new Date().toISOString());
      });
    // Anything left from before a reload goes up first.
    const first = setTimeout(flush, 0);
    const watch = navigator.geolocation.watchPosition(
      (p) => {
        setGps('on');
        const fix: QueuedFix = {
          latitude: p.coords.latitude,
          longitude: p.coords.longitude,
          at: new Date(p.timestamp).toISOString(),
          speedKmh: p.coords.speed === null ? null : Math.min(300, p.coords.speed * 3.6),
          heading:
            p.coords.heading === null || Number.isNaN(p.coords.heading)
              ? null
              : p.coords.heading % 360,
          accuracyM: Math.min(p.coords.accuracy, 100_000),
        };
        setQueuedFixes(tripId, [...queuedFixes(tripId), fix]);
        setQueued(queuedFixes(tripId).length);
      },
      (e) => setGps(e.code === e.PERMISSION_DENIED ? 'denied' : 'waiting'),
      { enableHighAccuracy: true, maximumAge: 5_000, timeout: 30_000 },
    );
    const timer = setInterval(flush, SEND_EVERY_MS);
    const online = flush;
    window.addEventListener('online', online);
    // Keep the screen on where the browser allows it, so the phone keeps reporting.
    let lock: { release: () => Promise<void> } | null = null;
    const nav = navigator as Navigator & {
      wakeLock?: { request: (k: 'screen') => Promise<{ release: () => Promise<void> }> };
    };
    nav.wakeLock
      ?.request('screen')
      .then((l) => (lock = l))
      .catch(() => undefined);
    return () => {
      navigator.geolocation.clearWatch(watch);
      clearInterval(timer);
      clearTimeout(first);
      window.removeEventListener('online', online);
      void lock?.release().catch(() => undefined);
      setGps('waiting');
    };
  }, [tenant, tripId]);

  if (!tenant) return null;

  const start = (routeId: string, direction: 'pickup' | 'drop') =>
    void run(
      () =>
        regionApi(tenant, '/v1/transport/trips', { method: 'POST', body: { routeId, direction } }),
      t('tr.tripStarted'),
      () => drive.reload(),
    );

  const end = () =>
    void run(
      async () => {
        if (tripId) {
          const { left } = await flushFixes(tenant, tripId);
          setQueued(left);
          if (left) throw new ApiError(0, 'still_queued', t('tr.stillQueued'));
        }
        return regionApi(tenant, `/v1/transport/trips/${tripId}/end`, { method: 'POST', body: {} });
      },
      t('tr.tripEnded'),
      async () => {
        if (tripId) setQueuedFixes(tripId, []);
        setMarked({});
        await drive.reload();
      },
    );

  const endAnyway = () =>
    void run(
      () => regionApi(tenant, `/v1/transport/trips/${tripId}/end`, { method: 'POST', body: {} }),
      t('tr.tripEnded'),
      async () => {
        if (tripId) setQueuedFixes(tripId, []);
        setError(null);
        await drive.reload();
      },
    );

  const mark = (studentId: string, event: 'boarded' | 'dropped' | 'absent') =>
    void run(
      () =>
        regionApi(tenant, `/v1/transport/trips/${tripId}/boarding`, {
          method: 'POST',
          body: { studentId, event },
        }),
      undefined,
      () => setMarked((m) => ({ ...m, [studentId]: event })),
    );

  const riders = (detail.data?.riders ?? []).filter(
    (a) => !running || a.direction === 'both' || a.direction === running.trip.direction,
  );
  const stopName = (sid: string) => detail.data?.stops.find((s) => s.id === sid)?.name ?? '';

  return (
    <PageShell title={t('tr.driveTitle')}>
      <p>
        <Link href="/home">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('tr.driveTitle')}</h1>
      {(tenantError || drive.error) && <Alert tone="error">{tenantError ?? drive.error}</Alert>}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div aria-live="polite">{notice && <Alert tone="success">{notice}</Alert>}</div>
      {error && <Alert tone="error">{error}</Alert>}
      {drive.data && drive.data.routes.length === 0 && <p>{t('tr.noRoutesToDrive')}</p>}

      {running && (
        <Card title={`${running.route.name} · ${directionLabel(running.trip.direction)}`}>
          <p role="status" style={{ marginTop: 0 }}>
            {t(`tr.gps.${gps}` as 'tr.gps.on')}
            {' · '}
            {queued ? t('tr.queued', { n: queued }) : t('tr.allSent')}
            {lastSent && ` · ${t('tr.lastSent', { time: clock(lastSent) })}`}
          </p>
          <p>{t('tr.keepOpen')}</p>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <Button disabled={busy} onClick={end}>
              {t('tr.endTrip')}
            </Button>
            {error && queued > 0 && (
              <Button variant="danger" disabled={busy} onClick={endAnyway}>
                {t('tr.endAnyway')}
              </Button>
            )}
          </div>

          {riders.length > 0 && (
            <>
              <h3 style={{ fontSize: 17 }}>{t('tr.riders')}</h3>
              <ul style={{ listStyle: 'none', padding: 0, margin: 0, display: 'grid', gap: 12 }}>
                {riders.map((a) => (
                  <li key={a.assignmentId}>
                    <strong>{a.name}</strong> · {stopName(a.stopId)}
                    {marked[a.studentId] &&
                      ` · ${t(`tr.be.${marked[a.studentId]}` as 'tr.be.boarded')}`}
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 4 }}>
                      <Button
                        variant="secondary"
                        disabled={busy}
                        onClick={() => mark(a.studentId, 'boarded')}
                      >
                        {t('tr.markBoarded', { name: a.name })}
                      </Button>
                      <Button
                        variant="secondary"
                        disabled={busy}
                        onClick={() => mark(a.studentId, 'dropped')}
                      >
                        {t('tr.markDropped', { name: a.name })}
                      </Button>
                      <Button
                        variant="secondary"
                        disabled={busy}
                        onClick={() => mark(a.studentId, 'absent')}
                      >
                        {t('tr.markAbsent', { name: a.name })}
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            </>
          )}
        </Card>
      )}

      {!running &&
        drive.data?.routes.map((r) => (
          <Card key={r.id} title={r.name}>
            <p style={{ marginTop: 0 }}>{t('tr.startHelp')}</p>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {(['pickup', 'drop'] as const).map((dir) => {
                const done = r.today.some((x) => x.direction === dir);
                return (
                  <Button key={dir} disabled={busy || done} onClick={() => start(r.id, dir)}>
                    {done
                      ? t('tr.ranToday', { direction: directionLabel(dir) })
                      : t('tr.startTrip', { direction: directionLabel(dir) })}
                  </Button>
                );
              })}
            </div>
          </Card>
        ))}
    </PageShell>
  );
}

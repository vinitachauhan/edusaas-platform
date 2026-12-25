import type { CurrentTenant } from './tenant';

/** Transport shapes (ADR 0014), as the API returns them. */

export interface Stop {
  id: string;
  seq: number;
  name: string;
  latitude: number;
  longitude: number;
  radiusM: number;
  pickupTime: string | null;
  dropTime: string | null;
  feeMinor: number | null;
}

export interface Position {
  latitude: number;
  longitude: number;
  speedKmh: number | null;
  heading: number | null;
  at: string;
}

export interface Trip {
  id: string;
  routeId: string;
  direction: 'pickup' | 'drop';
  date: string;
  status: 'running' | 'completed' | 'cancelled';
  source: 'app' | 'device' | 'console';
  startedAt: string;
  endedAt: string | null;
  position: Position | null;
}

export interface RouteSummary {
  id: string;
  branchId: string;
  name: string;
  code: string | null;
  vehicleId: string | null;
  driverStaffId: string | null;
  attendantStaffId: string | null;
  feeMinor: number;
  archived: boolean;
}

export interface RouteDetail {
  route: RouteSummary;
  access: 'manage' | 'crew' | 'family';
  vehicle: { registrationNo: string; kind: string; capacity: number } | null;
  driver: { name: string; phone: string | null } | null;
  attendant: { name: string; phone: string | null } | null;
  stops: Stop[];
  riders: {
    assignmentId: string;
    studentId: string;
    name: string;
    admissionNo: string | null;
    stopId: string;
    direction: 'both' | 'pickup' | 'drop';
    startsOn: string;
  }[];
  today: Trip[];
}

export interface LiveSnapshot {
  trip: Trip;
  route: { id: string; name: string };
  stops: (Stop & { arrivedAt: string | null; departedAt: string | null })[];
}

/** What the stream sends: the snapshot first, then the hub's events as they are. */
export type LiveEvent =
  | { type: 'snapshot'; snapshot: LiveSnapshot }
  | {
      type: 'position';
      latitude: number;
      longitude: number;
      speedKmh: number | null;
      heading: number | null;
      recordedAt: string;
    }
  | { type: 'stop'; stopId: string; kind: 'arrived' | 'departed'; at: string }
  | { type: 'status'; status: Trip['status']; at: string };

/**
 * Follows a trip live (ADR 0014 section 2): reads the server-sent event stream with
 * fetch, so the session cookie and tenant header go with it. If the stream cannot open
 * or drops, it polls the snapshot every 10 s and tries the stream again a minute later.
 * Returns the function that stops following.
 */
export function followTrip(
  tenant: CurrentTenant,
  tripId: string,
  on: (e: LiveEvent) => void,
  onMode: (mode: 'live' | 'polling' | 'ended') => void,
): () => void {
  let stopped = false;
  let ctrl: AbortController | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const url = new URL(`/v1/transport/trips/${tripId}/stream`, tenant.apiUrl);
  const headers = { 'x-tenant-id': tenant.tenantId, accept: 'text/event-stream' };

  const poll = async (untilRetry: number) => {
    if (stopped) return;
    onMode('polling');
    try {
      const res = await fetch(new URL(`/v1/transport/trips/${tripId}/live`, tenant.apiUrl), {
        credentials: 'include',
        headers: { 'x-tenant-id': tenant.tenantId },
      });
      if (res.ok) {
        const snap = (await res.json()) as LiveSnapshot;
        on({ type: 'snapshot', snapshot: snap });
        if (snap.trip.status !== 'running') {
          onMode('ended');
          return;
        }
      }
    } catch {
      // Offline for now; keep trying.
    }
    if (stopped) return;
    timer = setTimeout(() => (untilRetry <= 1 ? void stream() : void poll(untilRetry - 1)), 10_000);
  };

  const stream = async () => {
    if (stopped) return;
    ctrl = new AbortController();
    let ended = false;
    try {
      const res = await fetch(url, { credentials: 'include', headers, signal: ctrl.signal });
      if (!res.ok || !res.body) throw new Error(String(res.status));
      onMode('live');
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i: number;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const type = /^event: (.+)$/m.exec(chunk)?.[1];
          const data = /^data: (.+)$/m.exec(chunk)?.[1];
          if (!type || !data) continue;
          const parsed = JSON.parse(data) as Record<string, unknown>;
          const e = (
            type === 'snapshot'
              ? { type, snapshot: parsed as unknown as LiveSnapshot }
              : { ...parsed, type }
          ) as LiveEvent;
          on(e);
          if (
            (e.type === 'status' && e.status !== 'running') ||
            (e.type === 'snapshot' && e.snapshot.trip.status !== 'running')
          )
            ended = true;
        }
      }
    } catch {
      // Falls through to polling below.
    }
    if (stopped) return;
    if (ended) onMode('ended');
    else void poll(6);
  };

  void stream();
  return () => {
    stopped = true;
    ctrl?.abort();
    if (timer) clearTimeout(timer);
  };
}

/** Where the bus is along the line of stops, 0 (first stop) to stops-1 (last), for the schematic. */
export function progressAlong(
  stops: { latitude: number; longitude: number; arrivedAt: string | null }[],
  position: { latitude: number; longitude: number } | null,
): number | null {
  if (!position || !stops.length) return null;
  let last = -1;
  stops.forEach((s, i) => {
    if (s.arrivedAt) last = i;
  });
  if (last < 0) return 0;
  const next = stops[last + 1];
  if (!next) return stops.length - 1;
  const from = stops[last]!;
  const d = (
    a: { latitude: number; longitude: number },
    b: { latitude: number; longitude: number },
  ) =>
    Math.hypot(
      a.latitude - b.latitude,
      (a.longitude - b.longitude) * Math.cos((a.latitude * Math.PI) / 180),
    );
  const total = d(from, next);
  const left = d(position, next);
  const share = total > 0 ? Math.min(1, Math.max(0, 1 - left / total)) : 0;
  return last + share;
}

/** Fixes the driver app could not send yet, kept per trip so a dead zone loses nothing. */
const QUEUE = (tripId: string) => `eds.fixes.${tripId}`;

export interface QueuedFix {
  latitude: number;
  longitude: number;
  at: string;
  speedKmh: number | null;
  heading: number | null;
  accuracyM: number | null;
}

export function queuedFixes(tripId: string): QueuedFix[] {
  try {
    return JSON.parse(localStorage.getItem(QUEUE(tripId)) ?? '[]') as QueuedFix[];
  } catch {
    return [];
  }
}

export function setQueuedFixes(tripId: string, fixes: QueuedFix[]) {
  // The newest 500 are enough to redraw the run; older ones are dropped first.
  const keep = fixes.slice(-500);
  if (keep.length) localStorage.setItem(QUEUE(tripId), JSON.stringify(keep));
  else localStorage.removeItem(QUEUE(tripId));
}

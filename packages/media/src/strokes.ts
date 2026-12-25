import { z } from 'zod';

/**
 * The whiteboard as data (ADR 0012 §3). Every coordinate is in a fixed board space of
 * 1920×1080, rounded to a tenth of a unit when captured, so the same events always
 * draw the same board at any screen size.
 */
export const BOARD_W = 1920;
export const BOARD_H = 1080;
export const MAX_PAGES = 50;
export const MAX_POINTS = 4000;

export const PEN_COLOURS = ['#111111', '#d32f2f', '#1565c0', '#2e7d32', '#ef6c00', '#6a1b9a'];
export const HIGHLIGHT_COLOURS = ['#fff176', '#80deea', '#a5d6a7'];

const id = z.string().regex(/^[A-Za-z0-9_-]{6,40}$/);
const page = z
  .number()
  .int()
  .min(0)
  .max(MAX_PAGES - 1);
const base = {
  seq: z.number().int().min(0).max(10_000_000),
  /** Milliseconds from the start of the class. */
  t: z
    .number()
    .int()
    .min(0)
    .max(24 * 3600_000),
};

export const strokeEvent = z.object({
  ...base,
  kind: z.literal('stroke'),
  id,
  page,
  tool: z.enum(['pen', 'highlighter']),
  color: z.string().regex(/^#[0-9a-f]{6}$/),
  width: z.number().min(1).max(60),
  /** Flat [x, y, dt, x, y, dt, ...]: dt is milliseconds after `t`. */
  points: z
    .array(z.number().finite())
    .min(3)
    .max(MAX_POINTS * 3)
    .refine((p) => p.length % 3 === 0, 'points come in threes'),
});
export const eraseEvent = z.object({ ...base, kind: z.literal('erase'), id, page });
export const clearEvent = z.object({ ...base, kind: z.literal('clear'), page });
export const pageEvent = z.object({ ...base, kind: z.literal('page'), page });

export const boardEvent = z.discriminatedUnion('kind', [
  strokeEvent,
  eraseEvent,
  clearEvent,
  pageEvent,
]);
export type BoardEvent = z.infer<typeof boardEvent>;
export type StrokeEvent = z.infer<typeof strokeEvent>;

export const boardBatch = z.array(boardEvent).min(1).max(200);

const tenth = (v: number) => Math.round(v * 10) / 10;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** Rounds and clamps a stroke's points into board space; dt never goes backwards. */
export function normalisePoints(raw: readonly number[]): number[] {
  const out: number[] = [];
  let last = 0;
  for (let i = 0; i + 2 < raw.length; i += 3) {
    const dt = Math.max(last, Math.round(raw[i + 2]!));
    out.push(tenth(clamp(raw[i]!, 0, BOARD_W)), tenth(clamp(raw[i + 1]!, 0, BOARD_H)), dt);
    last = dt;
  }
  return out;
}

/** Events in the order they happened (by sequence number), without duplicates. */
export function orderEvents(events: readonly BoardEvent[]): BoardEvent[] {
  const seen = new Map<number, BoardEvent>();
  for (const e of events) if (!seen.has(e.seq)) seen.set(e.seq, e);
  return [...seen.values()].sort((a, b) => a.seq - b.seq);
}

export interface BoardState {
  page: number;
  /** Strokes on the current page, oldest first; `upTo` cuts strokes drawn after the time. */
  strokes: StrokeEvent[];
  /** How many points of each stroke are drawn (all of them unless cut by time). */
  visiblePoints: Map<string, number>;
}

/**
 * The board at a moment: replays events up to `atMs` (or all of them). Strokes still
 * being drawn at that moment show only the points drawn so far, so playback looks like
 * the live board did.
 */
export function boardAt(events: readonly BoardEvent[], atMs = Infinity): BoardState {
  const pages = new Map<number, StrokeEvent[]>();
  let current = 0;
  for (const e of orderEvents(events)) {
    if (e.t > atMs) break;
    switch (e.kind) {
      case 'stroke': {
        const list = pages.get(e.page) ?? [];
        list.push(e);
        pages.set(e.page, list);
        current = e.page;
        break;
      }
      case 'erase': {
        const list = pages.get(e.page);
        if (list)
          pages.set(
            e.page,
            list.filter((s) => s.id !== e.id),
          );
        break;
      }
      case 'clear':
        pages.set(e.page, []);
        break;
      case 'page':
        current = e.page;
        break;
    }
  }
  const strokes = pages.get(current) ?? [];
  const visiblePoints = new Map<string, number>();
  for (const s of strokes) {
    let n = s.points.length / 3;
    if (atMs !== Infinity) {
      n = 0;
      for (let i = 2; i < s.points.length; i += 3) if (s.t + s.points[i]! <= atMs) n++;
    }
    visiblePoints.set(s.id, Math.max(1, n));
  }
  return { page: current, strokes, visiblePoints };
}

/** The time the last event happened (and its last point), for the player's length. */
export function boardDuration(events: readonly BoardEvent[]): number {
  let end = 0;
  for (const e of events) {
    const last = e.kind === 'stroke' ? e.t + (e.points[e.points.length - 1] ?? 0) : e.t;
    end = Math.max(end, last);
  }
  return end;
}

/** Bytes an event takes when stored, for storage metering. */
export const eventBytes = (e: BoardEvent) => new TextEncoder().encode(JSON.stringify(e)).length;

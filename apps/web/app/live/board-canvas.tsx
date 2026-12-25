'use client';
import '../../lib/zod-csp';

import { type PointerEvent, useEffect, useMemo, useRef } from 'react';
import {
  BOARD_H,
  BOARD_W,
  type BoardEvent,
  type StrokeEvent,
  boardAt,
  renderBoard,
  toBoard,
} from '@edusaas/media';

/**
 * The board is always drawn at 1920×1080 device pixels (board space 1:1 at zoom 1), so
 * the live canvas, the recorded canvas track and playback draw identical pixels for the
 * same strokes (ADR 0012 §3); CSS scales it to the layout.
 */
export const CANVAS_W = BOARD_W;
export const CANVAS_H = BOARD_H;

export interface BoardViewState {
  zoom: number;
  panX: number;
  panY: number;
}

export interface Pen {
  tool: 'pen' | 'highlighter' | 'eraser';
  color: string;
  width: number;
}

interface Props {
  events: readonly BoardEvent[];
  /** Playback time in ms from the class start; omit for the live board (everything). */
  atMs?: number;
  /** Strokes still being drawn (mine, or the host's ink over the data channel). */
  preview?: readonly StrokeEvent[];
  view?: BoardViewState;
  label: string;
  /** Present only for the host: drawing on the board. */
  draw?: {
    pen: Pen;
    /** Milliseconds since the class started (the stroke's `t`). */
    now: () => number;
    /** Every point redraws locally; `broadcast` marks the ~12 a second sent to viewers. */
    onInk: (stroke: StrokeEvent, broadcast: boolean) => void;
    onStroke: (stroke: Omit<StrokeEvent, 'seq'>) => void;
    onErase: (id: string, page: number) => void;
  };
  onPointerPan?: (dx: number, dy: number) => void;
  canvasRef?: (el: HTMLCanvasElement | null) => void;
}

const newId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => (b % 36).toString(36)).join('');

/** The nearest stroke under a board point, for the eraser. */
function hit(strokes: readonly StrokeEvent[], x: number, y: number): StrokeEvent | null {
  for (let i = strokes.length - 1; i >= 0; i--) {
    const s = strokes[i]!;
    const r = s.width / 2 + 10;
    for (let j = 0; j + 1 < s.points.length; j += 3)
      if (Math.hypot(s.points[j]! - x, s.points[j + 1]! - y) <= r) return s;
  }
  return null;
}

export function BoardCanvas({
  events,
  atMs,
  preview = [],
  view,
  label,
  draw,
  onPointerPan,
  canvasRef,
}: Props) {
  const ref = useRef<HTMLCanvasElement | null>(null);
  const state = useMemo(() => boardAt(events, atMs ?? Infinity), [events, atMs]);
  const current = useRef<{ stroke: StrokeEvent; start: number; lastInk: number } | null>(null);
  const drag = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    const ctx = ref.current?.getContext('2d');
    if (!ctx) return;
    renderBoard(ctx, state, { width: CANVAS_W, height: CANVAS_H, ...view }, preview);
  }, [state, view, preview]);

  /** Pointer position in board units, through the zoom and the CSS scaling. */
  const at = (e: PointerEvent<HTMLCanvasElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    const px = ((e.clientX - box.left) / box.width) * CANVAS_W;
    const py = ((e.clientY - box.top) / box.height) * CANVAS_H;
    return toBoard({ width: CANVAS_W, height: CANVAS_H, ...view }, px, py);
  };

  const down = (e: PointerEvent<HTMLCanvasElement>) => {
    if (!draw) {
      if (onPointerPan) {
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { x: e.clientX, y: e.clientY };
      }
      return;
    }
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    const p = at(e);
    if (draw.pen.tool === 'eraser') {
      const s = hit(state.strokes, p.x, p.y);
      if (s) draw.onErase(s.id, state.page);
      return;
    }
    const start = draw.now();
    current.current = {
      start,
      lastInk: 0,
      stroke: {
        seq: 0,
        t: start,
        kind: 'stroke',
        id: newId(),
        page: state.page,
        tool: draw.pen.tool,
        color: draw.pen.color,
        width: draw.pen.width,
        points: [p.x, p.y, 0],
      },
    };
    draw.onInk(current.current.stroke, true);
  };

  const move = (e: PointerEvent<HTMLCanvasElement>) => {
    if (drag.current && onPointerPan) {
      const box = e.currentTarget.getBoundingClientRect();
      onPointerPan(
        ((drag.current.x - e.clientX) / box.width) * BOARD_W,
        ((drag.current.y - e.clientY) / box.height) * BOARD_H,
      );
      drag.current = { x: e.clientX, y: e.clientY };
      return;
    }
    const c = current.current;
    if (!c || !draw) return;
    if (draw.pen.tool === 'eraser') return;
    const p = at(e);
    const dt = draw.now() - c.start;
    c.stroke = { ...c.stroke, points: [...c.stroke.points, p.x, p.y, dt] };
    // Ink over the data channel ~12 times a second; the canvas redraws on every point.
    const send = performance.now() - c.lastInk > 80;
    if (send) c.lastInk = performance.now();
    draw.onInk(c.stroke, send);
  };

  const up = () => {
    drag.current = null;
    const c = current.current;
    current.current = null;
    if (!c || !draw) return;
    const { seq, ...stroke } = c.stroke;
    void seq;
    draw.onStroke(stroke);
  };

  return (
    <canvas
      ref={(el) => {
        ref.current = el;
        canvasRef?.(el);
      }}
      width={CANVAS_W}
      height={CANVAS_H}
      role="img"
      aria-label={label}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={up}
      data-strokes={state.strokes.length}
      data-page={state.page}
      style={{
        width: '100%',
        height: 'auto',
        aspectRatio: '16 / 9',
        display: 'block',
        touchAction: draw || onPointerPan ? 'none' : 'auto',
        cursor: draw ? 'crosshair' : onPointerPan ? 'grab' : 'default',
        border: '1px solid var(--eds-color-border)',
        borderRadius: 4,
        background: '#e0e0e0',
      }}
    />
  );
}

import { BOARD_H, BOARD_W, type BoardState, type StrokeEvent } from './strokes';

/** The part of CanvasRenderingContext2D the board uses (so tests can record calls). */
export interface BoardContext {
  fillStyle: unknown;
  strokeStyle: unknown;
  lineWidth: number;
  lineCap: string;
  lineJoin: string;
  globalAlpha: number;
  save(): void;
  restore(): void;
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void;
  fillRect(x: number, y: number, w: number, h: number): void;
  beginPath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  quadraticCurveTo(cx: number, cy: number, x: number, y: number): void;
  arc(x: number, y: number, r: number, start: number, end: number): void;
  stroke(): void;
  fill(): void;
}

export interface View {
  /** Canvas size in device pixels. */
  width: number;
  height: number;
  /** 1 = the whole board fits; up to 4. */
  zoom?: number;
  /** Top-left of the visible area in board units (when zoomed). */
  panX?: number;
  panY?: number;
  background?: string;
}

export const MAX_ZOOM = 4;

/** Keeps the pan inside the board for a zoom level. */
export function clampView(zoom: number, panX: number, panY: number) {
  const z = Math.min(MAX_ZOOM, Math.max(1, zoom));
  const maxX = BOARD_W - BOARD_W / z;
  const maxY = BOARD_H - BOARD_H / z;
  return {
    zoom: z,
    panX: Math.min(maxX, Math.max(0, panX)),
    panY: Math.min(maxY, Math.max(0, panY)),
  };
}

/** Board units to canvas pixels: one uniform scale (letterboxed), then zoom and pan. */
export function transformFor(view: View) {
  const { zoom, panX, panY } = clampView(view.zoom ?? 1, view.panX ?? 0, view.panY ?? 0);
  const fit = Math.min(view.width / BOARD_W, view.height / BOARD_H);
  const scale = fit * zoom;
  const offsetX = (view.width - BOARD_W * fit) / 2;
  const offsetY = (view.height - BOARD_H * fit) / 2;
  return { scale, x: offsetX - panX * scale, y: offsetY - panY * scale };
}

function drawStroke(ctx: BoardContext, s: StrokeEvent, count: number) {
  const p = s.points;
  const n = Math.min(count, p.length / 3);
  ctx.strokeStyle = s.color;
  ctx.fillStyle = s.color;
  ctx.globalAlpha = s.tool === 'highlighter' ? 0.35 : 1;
  ctx.lineWidth = s.width;
  if (n === 1) {
    ctx.beginPath();
    ctx.arc(p[0]!, p[1]!, s.width / 2, 0, Math.PI * 2);
    ctx.fill();
    return;
  }
  ctx.beginPath();
  ctx.moveTo(p[0]!, p[1]!);
  // Quadratic curves through the midpoints: smooth, and the same every time.
  for (let i = 1; i < n - 1; i++) {
    const x = p[i * 3]!;
    const y = p[i * 3 + 1]!;
    const nx = p[(i + 1) * 3]!;
    const ny = p[(i + 1) * 3 + 1]!;
    ctx.quadraticCurveTo(x, y, (x + nx) / 2, (y + ny) / 2);
  }
  ctx.lineTo(p[(n - 1) * 3]!, p[(n - 1) * 3 + 1]!);
  ctx.stroke();
}

/**
 * Draws the board (ADR 0012 §3). The live board and playback call this with the same
 * state, so they draw the same pixels; zoom redraws the vectors instead of scaling.
 */
export function renderBoard(
  ctx: BoardContext,
  state: BoardState,
  view: View,
  extra: readonly StrokeEvent[] = [],
) {
  const t = transformFor(view);
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1;
  ctx.fillStyle = '#e0e0e0';
  ctx.fillRect(0, 0, view.width, view.height);
  ctx.setTransform(t.scale, 0, 0, t.scale, t.x, t.y);
  ctx.fillStyle = view.background ?? '#ffffff';
  ctx.fillRect(0, 0, BOARD_W, BOARD_H);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  for (const s of state.strokes) drawStroke(ctx, s, state.visiblePoints.get(s.id) ?? Infinity);
  // Strokes still being drawn live (previews), on top.
  for (const s of extra) drawStroke(ctx, s, Infinity);
  ctx.restore();
}

/** Canvas pixel → board point, for drawing with a pointer. */
export function toBoard(view: View, px: number, py: number) {
  const t = transformFor(view);
  return { x: (px - t.x) / t.scale, y: (py - t.y) / t.scale };
}

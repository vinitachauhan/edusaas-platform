import { describe, expect, it } from 'vitest';
import {
  boardAt,
  boardBatch,
  type BoardContext,
  type BoardEvent,
  boardDuration,
  clampView,
  correction,
  daysLeft,
  deleteAtFor,
  encodeArgs,
  frameSharpness,
  laplacianVariance,
  lifecycleDue,
  liveMark,
  normalisePoints,
  packageArgs,
  parseVmafLog,
  percentile,
  presenceSeconds,
  qcDecision,
  renderBoard,
  segmentAt,
  sharpnessRatios,
  storagePerHour,
  toBoard,
  transformFor,
  vmafArgs,
} from '../src';

/** Records every drawing call, so two renders can be compared exactly. */
function recorder() {
  const calls: string[] = [];
  const props: Record<string, unknown> = {};
  const ctx = new Proxy({} as BoardContext, {
    get(_t, k: string) {
      if (k in props) return props[k];
      return (...args: unknown[]) => calls.push(`${k}(${args.join(',')})`);
    },
    set(_t, k: string, v) {
      props[k] = v;
      calls.push(`${k}=${String(v)}`);
      return true;
    },
  });
  return { ctx, calls };
}

const stroke = (seq: number, id: string, t: number, pts: number[], page = 0): BoardEvent => ({
  seq,
  t,
  kind: 'stroke',
  id,
  page,
  tool: 'pen',
  color: '#111111',
  width: 4,
  points: pts,
});

const events: BoardEvent[] = [
  stroke(0, 'stroke-a', 1000, [10, 10, 0, 100, 100, 50, 200, 120, 100]),
  stroke(1, 'stroke-b', 3000, [300, 300, 0, 400, 300, 40]),
  { seq: 2, t: 5000, kind: 'erase', id: 'stroke-a', page: 0 },
  stroke(3, 'stroke-c', 6000, [50, 50, 0], 1),
  { seq: 4, t: 7000, kind: 'page', page: 0 },
  stroke(5, 'stroke-d', 8000, [500, 500, 0, 600, 650, 30, 700, 700, 60]),
];

describe('board strokes', () => {
  it('validates batches and rejects bad points', () => {
    expect(boardBatch.safeParse(events).success).toBe(true);
    expect(boardBatch.safeParse([{ ...events[0], points: [1, 2] }]).success).toBe(false);
    expect(boardBatch.safeParse([{ ...events[0], color: 'red' }]).success).toBe(false);
  });

  it('normalises points into board space, a tenth of a unit, time never backwards', () => {
    expect(normalisePoints([-5, 2000, 10, 12.345, 50.06, 5])).toEqual([
      0, 1080, 10, 12.3, 50.1, 10,
    ]);
  });

  it('replays erase, pages and time', () => {
    expect(boardAt(events, 4000).strokes.map((s) => s.id)).toEqual(['stroke-a', 'stroke-b']);
    expect(boardAt(events, 5500).strokes.map((s) => s.id)).toEqual(['stroke-b']);
    const p1 = boardAt(events, 6500);
    expect(p1.page).toBe(1);
    expect(p1.strokes.map((s) => s.id)).toEqual(['stroke-c']);
    expect(boardAt(events).strokes.map((s) => s.id)).toEqual(['stroke-b', 'stroke-d']);
    // Half-way through a stroke only its points so far show.
    expect(boardAt(events, 1060).visiblePoints.get('stroke-a')).toBe(2);
    expect(boardDuration(events)).toBe(8060);
  });

  it('a clear empties only its page, duplicates (retries) count once', () => {
    const more = [...events, { seq: 6, t: 9000, kind: 'clear', page: 0 } as BoardEvent, events[1]!];
    expect(boardAt(more).strokes).toEqual([]);
  });
});

describe('board rendering (pixel-perfect playback)', () => {
  const view = { width: 1280, height: 720 };

  it('the live board, built from batches as they arrive, draws exactly what playback draws', () => {
    // Live: batches arrive out of order and with a retry.
    const live: BoardEvent[] = [];
    for (const batch of [
      [events[1]!, events[0]!],
      [events[2]!],
      [events[2]!, events[3]!, events[4]!],
      [events[5]!],
    ])
      live.push(...batch);
    const a = recorder();
    renderBoard(a.ctx, boardAt(live), view);
    const b = recorder();
    renderBoard(b.ctx, boardAt([...events].reverse()), view);
    expect(a.calls).toEqual(b.calls);
    expect(a.calls.length).toBeGreaterThan(10);
  });

  it('zoom redraws vectors with a larger transform, pan stays on the board', () => {
    expect(transformFor({ width: 1920, height: 1080 })).toEqual({ scale: 1, x: 0, y: 0 });
    const z = transformFor({ width: 1920, height: 1080, zoom: 2, panX: 960, panY: 540 });
    expect(z).toEqual({ scale: 2, x: -1920, y: -1080 });
    expect(clampView(9, 5000, -3)).toEqual({ zoom: 4, panX: 1440, panY: 0 });
    // Letterboxed: a square canvas fits the board's width.
    const sq = transformFor({ width: 960, height: 960 });
    expect(sq.scale).toBe(0.5);
    expect(sq.y).toBe(210);
    const p = toBoard({ width: 960, height: 960 }, 480, 480);
    expect(p).toEqual({ x: 960, y: 540 });
  });
});

describe('encode profiles', () => {
  it('board: SVT-AV1 screen content at 5 fps, up to 1080p', () => {
    const a = encodeArgs('raw.webm', 'out.mp4', { kind: 'board', source: 'screen' });
    expect(a).toContain('libsvtav1');
    expect(a.join(' ')).toContain('scm=1');
    expect(a.join(' ')).toContain('fps=5');
    expect(a.join(' ')).toContain('min(1080,ih)');
    expect(a).toContain('-an');
    const cam = encodeArgs('raw.webm', 'out.mp4', { kind: 'board', source: 'board_camera' });
    expect(cam.join(' ')).toContain('scm=2');
    expect(cam.join(' ')).toContain('fps=10');
  });

  it('camera: AV1 or HEVC, CPU or GPU', () => {
    const av1 = encodeArgs('r', 'o', { kind: 'camera' });
    expect(av1).toContain('libsvtav1');
    expect(av1.join(' ')).toContain('min(720,ih)');
    const hevc = encodeArgs(
      'r',
      'o',
      { kind: 'camera' },
      { encoder: 'svt', cameraCodec: 'hevc', audioKbps: 40 },
    );
    expect(hevc).toContain('libx265');
    const gpu = encodeArgs(
      'r',
      'o',
      { kind: 'camera' },
      { encoder: 'nvenc', cameraCodec: 'av1', audioKbps: 40 },
    );
    expect(gpu).toContain('av1_nvenc');
  });

  it('audio: Opus mono 48 kHz, bitrate kept within 32-48 kbps', () => {
    const a = encodeArgs(
      'r',
      'o',
      { kind: 'audio' },
      { encoder: 'svt', cameraCodec: 'av1', audioKbps: 96 },
    );
    expect(a).toEqual(expect.arrayContaining(['libopus', '48k', '48000', 'voip']));
    expect(
      encodeArgs('r', 'o', { kind: 'audio' }, { encoder: 'svt', cameraCodec: 'av1', audioKbps: 8 }),
    ).toContain('32k');
  });

  it('VMAF and packaging command lines', () => {
    expect(vmafArgs('e.mp4', 'r.webm', 5, 'C:\\tmp\\v.json').join(' ')).toContain(
      "log_path='C\\:/tmp/v.json'",
    );
    const p = packageArgs('e.mp4', 'out');
    expect(p).toEqual(
      expect.arrayContaining(['dash', '-hls_playlist', '1', 'out/manifest.mpd', 'copy']),
    );
  });

  it('text sharpness: a crisp edge scores higher than a blurred one', () => {
    const w = 8;
    const h = 8;
    const crisp = new Uint8Array(w * h).map((_, i) => (i % w < 4 ? 0 : 255));
    const blur = new Uint8Array(w * h).map((_, i) => [0, 0, 40, 100, 155, 215, 255, 255][i % w]!);
    expect(laplacianVariance(crisp, w, h)).toBeGreaterThan(laplacianVariance(blur, w, h));
    expect(frameSharpness(new Uint8Array([...crisp, ...blur]), w, h)).toHaveLength(2);
    expect(sharpnessRatios([100, 0.5], [95, 3])).toEqual([0.95, 1]);
  });
});

describe('QC decision', () => {
  const good = { rawDurationMs: 3_600_000, encodedDurationMs: 3_600_400, decodeOk: true };

  it('board passes only with VMAF and sharpness above the thresholds', () => {
    expect(
      qcDecision('board', { ...good, vmafMean: 94, vmafP5: 85, sharpnessRatios: [0.97, 0.92] })
        .passed,
    ).toBe(true);
    const low = qcDecision('board', {
      ...good,
      vmafMean: 94,
      vmafP5: 85,
      sharpnessRatios: [0.97, 0.95, 0.96, 0.79],
    });
    expect(low).toMatchObject({ passed: false, reasons: ['sharpness_min_low'] });
    expect(
      qcDecision('board', { ...good, vmafMean: 85, vmafP5: 70, sharpnessRatios: [1] }).reasons,
    ).toEqual(['vmaf_low', 'vmaf_p5_low']);
  });

  it('a check that did not run fails (never frees a raw file)', () => {
    expect(qcDecision('board', good).reasons).toEqual(['vmaf_missing', 'sharpness_missing']);
    expect(qcDecision('camera', good).reasons).toEqual(['vmaf_missing']);
    expect(qcDecision('audio', { ...good, encodedDurationMs: 0 }).reasons).toEqual([
      'duration_unknown',
    ]);
  });

  it('duration must match within 1 s or 1%', () => {
    expect(qcDecision('audio', { ...good, encodedDurationMs: 3_600_000 - 30_000 }).passed).toBe(
      true,
    );
    expect(qcDecision('audio', { ...good, encodedDurationMs: 3_600_000 - 40_000 }).reasons).toEqual(
      ['duration_mismatch'],
    );
    expect(qcDecision('camera', { ...good, decodeOk: false, vmafMean: 90 }).reasons).toEqual([
      'decode_error',
    ]);
  });

  it('reads libvmaf logs', () => {
    const frames = Array.from({ length: 20 }, (_, i) => ({ metrics: { vmaf: 80 + i } }));
    expect(
      parseVmafLog(JSON.stringify({ frames, pooled_metrics: { vmaf: { mean: 89.5 } } })),
    ).toEqual({
      mean: 89.5,
      p5: 80,
    });
    expect(() => parseVmafLog('{"frames":[]}')).toThrow();
  });
});

describe('lifecycle', () => {
  const ended = new Date('2027-01-01T10:00:00Z');
  const day = 86_400_000;

  it('90 days, 180 with the add-on, never sooner than 10 days after a warning', () => {
    expect(deleteAtFor(ended, false, null).toISOString()).toBe('2027-04-01T10:00:00.000Z');
    expect(deleteAtFor(ended, true, null).getTime() - ended.getTime()).toBe(180 * day);
    const warned = new Date(ended.getTime() + 85 * day);
    expect(deleteAtFor(ended, false, warned).getTime()).toBe(warned.getTime() + 10 * day);
  });

  it('tier at 14 days, warning at day 80, deletion only after a warning', () => {
    const r = {
      endedAt: ended,
      deleteAt: deleteAtFor(ended, false, null),
      warnedAt: null,
      tier: 'hot' as const,
      mediaDeletedAt: null,
    };
    const at = (d: number) => new Date(ended.getTime() + d * day);
    expect(lifecycleDue(r, at(13))).toEqual({ moveTier: false, warn: false, remove: false });
    expect(lifecycleDue(r, at(14))).toEqual({ moveTier: true, warn: false, remove: false });
    expect(lifecycleDue(r, at(80)).warn).toBe(true);
    // Overdue but never warned: warn first, do not delete.
    expect(lifecycleDue(r, at(95))).toMatchObject({ warn: true, remove: false });
    expect(lifecycleDue({ ...r, warnedAt: at(80), tier: 'infrequent' }, at(90))).toEqual({
      moveTier: false,
      warn: false,
      remove: true,
    });
    expect(daysLeft(r.deleteAt, at(80))).toBe(10);
  });
});

describe('auto-attendance', () => {
  const start = new Date('2027-01-01T09:00:00Z');
  const end = new Date('2027-01-01T09:40:00Z');
  const m = (a: number, b: number | null) => ({
    from: new Date(start.getTime() + a * 60_000),
    to: b === null ? null : new Date(start.getTime() + b * 60_000),
  });

  it('counts overlapping intervals once and open ones to the end', () => {
    expect(presenceSeconds([m(0, 10), m(5, 15), m(30, null)], start, end)).toBe(25 * 60);
  });

  it('present, late and absent', () => {
    expect(liveMark([m(1, 40)], start, end, 40).status).toBe('present');
    expect(liveMark([m(12, 40)], start, end, 40).status).toBe('late');
    expect(liveMark([m(0, 10), m(30, 35)], start, end, 40).status).toBe('absent');
    expect(liveMark([], start, end, 40)).toEqual({ status: 'absent', seconds: 0, firstJoin: null });
    // A class ended after 20 of 45 minutes: 15 minutes attended is enough.
    const early = new Date(start.getTime() + 20 * 60_000);
    expect(liveMark([m(0, 15)], start, early, 45).status).toBe('present');
  });
});

describe('metrics and sync', () => {
  it('nearest-rank p95', () => {
    const xs = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(percentile(xs, 95)).toBe(95);
    expect(percentile([], 95)).toBeNull();
  });

  it('storage per lecture hour against the 300 MB target', () => {
    const r = storagePerHour(
      [
        { kind: 'board', bytes: 160_000_000 },
        { kind: 'camera', bytes: 300_000_000 },
        { kind: 'audio', bytes: 36_000_000 },
        { kind: 'data', bytes: 4_000_000 },
      ],
      2,
    );
    expect(r.perHour).toEqual({
      board: 80_000_000,
      camera: 150_000_000,
      audio: 18_000_000,
      data: 2_000_000,
      total: 250_000_000,
    });
    expect(r.withinTarget).toBe(true);
    expect(storagePerHour([], 0).withinTarget).toBeNull();
  });

  it('finds the segment playing and corrects drift beyond 150 ms', () => {
    const segs = [
      { id: 'a', kind: 'board' as const, offsetMs: 0, durationMs: 60_000 },
      { id: 'b', kind: 'board' as const, offsetMs: 90_000, durationMs: 60_000 },
    ];
    expect(segmentAt(segs, 'board', 30_000)?.id).toBe('a');
    expect(segmentAt(segs, 'board', 70_000)).toBeNull();
    expect(segmentAt(segs, 'board', 100_000)?.id).toBe('b');
    expect(correction(100_000, segs[1]!, 10.1)).toBeNull();
    expect(correction(100_000, segs[1]!, 10.5)).toBe(10);
  });
});

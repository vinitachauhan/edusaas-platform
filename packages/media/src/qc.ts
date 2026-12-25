import { type TrackKind } from './encode';

/** QC thresholds (ADR 0012 §5); configuration, so the benchmark can tune them. */
export interface QcThresholds {
  boardVmafMean: number;
  boardVmafP5: number;
  boardSharpnessMean: number;
  boardSharpnessMin: number;
  cameraVmafMean: number;
  durationToleranceMs: number;
  durationTolerancePct: number;
}

export const DEFAULT_QC: QcThresholds = {
  boardVmafMean: 90,
  boardVmafP5: 80,
  boardSharpnessMean: 0.9,
  boardSharpnessMin: 0.8,
  cameraVmafMean: 80,
  durationToleranceMs: 1000,
  durationTolerancePct: 1,
};

export interface QcMeasures {
  rawDurationMs: number;
  encodedDurationMs: number;
  decodeOk: boolean;
  vmafMean?: number | null;
  vmafP5?: number | null;
  /** Encoded over raw sharpness, per sampled board frame. */
  sharpnessRatios?: number[] | null;
}

export interface QcResult {
  passed: boolean;
  reasons: string[];
  vmaf: number | null;
  sharpness: number | null;
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);

/**
 * Pass or fail, with every reason. Missing measures fail: a check that did not run
 * never lets a raw file go.
 */
export function qcDecision(kind: TrackKind, m: QcMeasures, t: QcThresholds = DEFAULT_QC): QcResult {
  const reasons: string[] = [];
  if (!m.decodeOk) reasons.push('decode_error');
  const tolerance = Math.max(
    t.durationToleranceMs,
    (m.rawDurationMs * t.durationTolerancePct) / 100,
  );
  if (!(m.rawDurationMs > 0) || !(m.encodedDurationMs > 0)) reasons.push('duration_unknown');
  else if (Math.abs(m.rawDurationMs - m.encodedDurationMs) > tolerance)
    reasons.push('duration_mismatch');

  let sharpness: number | null = null;
  if (kind === 'board') {
    if (m.vmafMean == null || m.vmafP5 == null) reasons.push('vmaf_missing');
    else {
      if (m.vmafMean < t.boardVmafMean) reasons.push('vmaf_low');
      if (m.vmafP5 < t.boardVmafP5) reasons.push('vmaf_p5_low');
    }
    const r = (m.sharpnessRatios ?? []).filter((x) => Number.isFinite(x));
    if (!r.length) reasons.push('sharpness_missing');
    else {
      sharpness = mean(r);
      if (sharpness < t.boardSharpnessMean) reasons.push('sharpness_low');
      if (Math.min(...r) < t.boardSharpnessMin) reasons.push('sharpness_min_low');
    }
  } else if (kind === 'camera') {
    if (m.vmafMean == null) reasons.push('vmaf_missing');
    else if (m.vmafMean < t.cameraVmafMean) reasons.push('vmaf_low');
  }
  return { passed: reasons.length === 0, reasons, vmaf: m.vmafMean ?? null, sharpness };
}

/** Mean and 5th percentile from libvmaf's JSON log. */
export function parseVmafLog(json: string): { mean: number; p5: number } {
  const log = JSON.parse(json) as {
    frames?: { metrics?: { vmaf?: number } }[];
    pooled_metrics?: { vmaf?: { mean?: number } };
  };
  const scores = (log.frames ?? [])
    .map((f) => f.metrics?.vmaf)
    .filter((v): v is number => typeof v === 'number');
  if (!scores.length) throw new Error('VMAF log has no frame scores');
  const sorted = [...scores].sort((a, b) => a - b);
  const p5 = sorted[Math.max(0, Math.ceil(sorted.length * 0.05) - 1)]!;
  return { mean: log.pooled_metrics?.vmaf?.mean ?? mean(scores), p5 };
}

/** Encoded over raw sharpness, frame by frame; a blank raw frame counts as kept. */
export function sharpnessRatios(raw: number[], encoded: number[]): number[] {
  const n = Math.min(raw.length, encoded.length);
  const out: number[] = [];
  for (let i = 0; i < n; i++) out.push(raw[i]! < 1 ? 1 : Math.min(1.5, encoded[i]! / raw[i]!));
  return out;
}

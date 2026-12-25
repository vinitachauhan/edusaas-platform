/** Player sync (ADR 0012 §6): segments placed on the class timeline, one master clock. */
export interface Segment {
  id: string;
  kind: 'board' | 'camera' | 'audio';
  /** Milliseconds from the class start. */
  offsetMs: number;
  durationMs: number;
}

/** The segment of a kind playing at `t` (the latest one that covers it), if any. */
export function segmentAt<S extends Segment>(
  segments: readonly S[],
  kind: S['kind'],
  t: number,
): S | null {
  let found: S | null = null;
  for (const s of segments)
    if (s.kind === kind && t >= s.offsetMs && t < s.offsetMs + s.durationMs)
      if (!found || s.offsetMs >= found.offsetMs) found = s;
  return found;
}

/** Class length: the end of the last segment or board event. */
export function timelineLength(segments: readonly Segment[], boardEndMs = 0): number {
  return Math.max(boardEndMs, ...segments.map((s) => s.offsetMs + s.durationMs), 0);
}

export const DRIFT_TOLERANCE_MS = 150;

/**
 * Where a follower element should be (seconds into its segment) if it has drifted
 * from the master clock by more than the tolerance; null when it is close enough.
 */
export function correction(
  masterMs: number,
  segment: Segment,
  elementSeconds: number,
): number | null {
  const want = (masterMs - segment.offsetMs) / 1000;
  if (want < 0 || want * 1000 > segment.durationMs) return null;
  return Math.abs(want - elementSeconds) * 1000 > DRIFT_TOLERANCE_MS ? want : null;
}

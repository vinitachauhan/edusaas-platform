/** Quality and storage figures (ADR 0012 §8, §10). */
export const JOIN_TARGET_MS = 5000;

/** Storage per lecture hour, bytes, by track (ADR 0012 §8): 300 MB in all. */
export const STORAGE_TARGET_PER_HOUR = {
  board: 90_000_000,
  camera: 180_000_000,
  audio: 20_000_000,
  data: 10_000_000,
  total: 300_000_000,
} as const;

/** Nearest-rank percentile; null for no samples. */
export function percentile(xs: readonly number[], p: number): number | null {
  const v = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const rank = Math.max(1, Math.ceil((p / 100) * v.length));
  return v[rank - 1]!;
}

export const average = (xs: readonly number[]) =>
  xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;

export interface StorageRow {
  kind: 'board' | 'camera' | 'audio' | 'data';
  bytes: number;
}

/**
 * Bytes per recorded hour by track kind, against the target. `hours` is the total
 * length of the recorded classes counted.
 */
export function storagePerHour(rows: readonly StorageRow[], hours: number) {
  const by = { board: 0, camera: 0, audio: 0, data: 0 };
  for (const r of rows) by[r.kind] += r.bytes;
  const per = (b: number) => (hours > 0 ? Math.round(b / hours) : null);
  const total = by.board + by.camera + by.audio + by.data;
  return {
    hours,
    perHour: {
      board: per(by.board),
      camera: per(by.camera),
      audio: per(by.audio),
      data: per(by.data),
      total: per(total),
    },
    target: STORAGE_TARGET_PER_HOUR,
    withinTarget: hours > 0 ? total / hours <= STORAGE_TARGET_PER_HOUR.total : null,
  };
}

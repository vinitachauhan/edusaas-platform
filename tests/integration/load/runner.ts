/**
 * A small closed-loop load generator: `concurrency` virtual users each send their
 * next request as soon as the previous answer arrives, until `total` requests are
 * done. Every latency is kept, so the percentiles are exact (no histogram buckets).
 */
export interface LoadRequest {
  method: 'GET' | 'POST' | 'PUT';
  path: string;
  body?: unknown;
}

export interface LoadResult {
  name: string;
  requests: number;
  concurrency: number;
  errors: number;
  statuses: Record<string, number>;
  /** Up to three response bodies per failing status, to see why. */
  failures: Record<string, string[]>;
  seconds: number;
  rps: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

const pct = (sorted: number[], p: number) =>
  sorted.length
    ? sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!
    : 0;

export async function runLoad(opts: {
  name: string;
  baseUrl: string;
  headers: Record<string, string>;
  concurrency: number;
  total: number;
  request: (i: number) => LoadRequest;
  /** Statuses that count as success (default 2xx). */
  ok?: (status: number) => boolean;
}): Promise<LoadResult> {
  const ok = opts.ok ?? ((s: number) => s >= 200 && s < 300);
  const latencies: number[] = [];
  const statuses: Record<string, number> = {};
  const failures: Record<string, string[]> = {};
  let errors = 0;
  let next = 0;
  const started = performance.now();
  const user = async () => {
    for (;;) {
      const i = next++;
      if (i >= opts.total) return;
      const r = opts.request(i);
      const t0 = performance.now();
      let status: number;
      try {
        const res = await fetch(opts.baseUrl + r.path, {
          method: r.method,
          headers: { ...opts.headers, ...(r.body ? { 'content-type': 'application/json' } : {}) },
          body: r.body ? JSON.stringify(r.body) : undefined,
        });
        const text = await res.text();
        status = res.status;
        if (!ok(status) && (failures[status] ??= []).length < 3)
          failures[status]!.push(text.slice(0, 300));
      } catch {
        status = 0;
      }
      latencies.push(performance.now() - t0);
      statuses[status] = (statuses[status] ?? 0) + 1;
      if (!ok(status)) errors++;
    }
  };
  await Promise.all(Array.from({ length: opts.concurrency }, user));
  const seconds = (performance.now() - started) / 1000;
  const sorted = latencies.sort((a, b) => a - b);
  const r1 = (n: number) => Math.round(n);
  return {
    name: opts.name,
    requests: sorted.length,
    concurrency: opts.concurrency,
    errors,
    statuses,
    failures,
    seconds: Math.round(seconds * 10) / 10,
    rps: Math.round(sorted.length / seconds),
    p50: r1(pct(sorted, 50)),
    p95: r1(pct(sorted, 95)),
    p99: r1(pct(sorted, 99)),
    max: r1(sorted[sorted.length - 1] ?? 0),
  };
}

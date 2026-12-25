import { writeFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { type LoadResult, runLoad } from './runner';

/**
 * The peak-day scenarios against a deployed region (staging), over HTTPS only.
 * Unlike peak.load.ts nothing runs in process: the suite signs in with an Enterprise
 * API key of a dedicated load tenant, seeds that tenant through the public API (once;
 * later runs reuse it) and measures what a school would feel.
 *
 * Required:
 *   LOAD_BASE_URL   the regional API, e.g. https://api.in.staging.example.com
 *   LOAD_TENANT_ID  the load tenant (Enterprise plan, created for this only)
 *   LOAD_API_KEY    eak_… key of a role holding org.structure.manage, students.manage,
 *                   attendance marking, fee structure and collection permissions
 *   LOAD_CONFIRM    must equal "staging": the suite writes students, registers and
 *                   payments, and must never point at a production school
 * Optional: LOAD_CONCURRENCY (50), LOAD_OUT=<file>.
 *
 * Staging must run with API_KEY_RATE_PER_MINUTE raised (100000) for the run: one key
 * here stands in for hundreds of teachers' sessions, and the per-key limit (600 a
 * minute by default) would otherwise turn the scenarios into 429s. Seeding waits the
 * limit out, so a first run at the default limit is slow but still completes.
 * The load tenant needs a branch and a current academic year, with the daily
 * attendance lock at 23:59 (attendance settings) so registers can be saved all day.
 *
 * Payroll is not here: running payroll is a permission no API key may hold. It is a
 * background job; its duration is watched by the worker alarms instead.
 */
const BASE = process.env.LOAD_BASE_URL?.replace(/\/$/, '');
const TENANT = process.env.LOAD_TENANT_ID;
const KEY = process.env.LOAD_API_KEY;
const configured = !!(BASE && TENANT && KEY);
if (configured && process.env.LOAD_CONFIRM !== 'staging')
  throw new Error('Set LOAD_CONFIRM=staging: this suite writes data to the tenant it targets.');

const CLASSES = 25;
const SECTIONS_PER_CLASS = 5;
const SECTION_SIZE = 40;
const CONCURRENCY = Number(process.env.LOAD_CONCURRENCY ?? 50);
const PAGE_P95_MS = 2000;
const ATTENDANCE_P95_MS = 1000;
const runId = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
const today = new Date().toISOString().slice(0, 10);

const headers = () => ({ authorization: `Bearer ${KEY}`, 'x-tenant-id': TENANT! });

/** One seeding call; waits out the per-key rate limit instead of failing. */
async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  for (;;) {
    const res = await fetch(BASE + path, {
      method,
      headers: { ...headers(), ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    if (res.status === 429) {
      const wait = Number(JSON.parse(text).error?.details?.retryAfterSeconds ?? 5);
      await new Promise((r) => setTimeout(r, Math.min(wait, 60) * 1000));
      continue;
    }
    if (!res.ok) throw new Error(`${method} ${path} → ${res.status}: ${text.slice(0, 300)}`);
    return (text ? JSON.parse(text) : {}) as T;
  }
}

/** Runs `fn` over `items`, `n` at a time. */
async function pool<T>(items: T[], n: number, fn: (item: T) => Promise<unknown>) {
  let i = 0;
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (i < items.length) await fn(items[i++]!);
    }),
  );
}

interface Group {
  id: string;
  parentId: string | null;
  branchId: string;
  kind: string;
  name: string;
}

describe.skipIf(!configured)('Peak-day load against staging (ADR 0015 section 5)', () => {
  const sections: { id: string; classId: string; students: string[] }[] = [];
  const results: (LoadResult | Record<string, unknown>)[] = [];
  const pick = <T>(xs: T[], i: number) => xs[(i * 7919) % xs.length]!;

  beforeAll(async () => {
    const started = Date.now();
    const structure = await call<{
      branches: { id: string; archived: boolean }[];
      groups: Group[];
    }>('GET', '/v1/structure');
    const branchId = structure.branches.find((b) => !b.archived)?.id;
    if (!branchId) throw new Error('The load tenant needs a branch');
    const groups = [...structure.groups];
    const ensure = async (name: string, kind: string, parentId: string | null) =>
      groups.find((g) => g.name === name && g.parentId === parentId)?.id ??
      (await call<{ id: string }>('POST', '/v1/groups', { branchId, parentId, kind, name })).id;

    let created = 0;
    for (let c = 1; c <= CLASSES; c++) {
      const classId = await ensure(`Load ${c}`, 'class', null);
      for (let s = 0; s < SECTIONS_PER_CLASS; s++) {
        const id = await ensure(`Load ${c}${String.fromCharCode(65 + s)}`, 'section', classId);
        const list = await call<{ students: { id: string }[] }>(
          'GET',
          `/v1/students?groupId=${id}&limit=${SECTION_SIZE}`,
        );
        const students = list.students.map((x) => x.id);
        const missing = Array.from(
          { length: SECTION_SIZE - students.length },
          (_, k) => k + students.length,
        );
        await pool(missing, 10, async (k) => {
          const r = await call<{ id: string }>('POST', '/v1/students', {
            groupId: id,
            fullName: `Load Student ${c}-${s}-${k}`,
          });
          students.push(r.id);
          created++;
        });
        sections.push({ id, classId, students });
      }
    }

    // Fee invoices once per tenant: the head's existence marks it done.
    const heads = await call<{ heads: { name: string }[] }>('GET', '/v1/fees/heads');
    if (!heads.heads.some((h) => h.name === 'Load tuition')) {
      const head = (await call<{ id: string }>('POST', '/v1/fees/heads', { name: 'Load tuition' }))
        .id;
      for (const groupId of [...new Set(sections.map((s) => s.classId))]) {
        const st = await call<{ id: string }>('POST', '/v1/fees/structures', {
          groupId,
          name: `Load fees ${groupId.slice(0, 8)}`,
          instalments: [
            { name: 'Term 1', dueOn: today, lines: [{ headId: head, amountMinor: 100_000_000 }] },
          ],
        });
        await call('POST', `/v1/fees/structures/${st.id}/apply`, {});
      }
    }
    results.push({
      name: 'seed',
      sections: sections.length,
      studentsCreated: created,
      seconds: (Date.now() - started) / 1000,
    });
  }, 3_600_000);

  it('results day: profiles and class lists stay under 2 s at p95', async () => {
    const students = sections.flatMap((s) => s.students);
    const r = await runLoad({
      name: 'staging-results-day-reads',
      baseUrl: BASE!,
      headers: headers(),
      concurrency: CONCURRENCY,
      total: 3000,
      request: (i) =>
        i % 3 === 0
          ? { method: 'GET', path: `/v1/students?groupId=${pick(sections, i).id}` }
          : { method: 'GET', path: `/v1/students/${pick(students, i)}` },
    });
    results.push(r);
    expect(r.errors).toBe(0);
    expect(r.p95).toBeLessThan(PAGE_P95_MS);
  });

  it('morning attendance: every section saves its register under 1 s at p95', async () => {
    // baseVersion null merges with what is there, so the suite can be re-run on one day.
    const r = await runLoad({
      name: 'staging-attendance-save',
      baseUrl: BASE!,
      headers: headers(),
      concurrency: CONCURRENCY,
      total: sections.length,
      request: (i) => ({
        method: 'PUT',
        path: '/v1/attendance/sessions',
        body: {
          kind: 'daily',
          groupId: sections[i]!.id,
          date: today,
          baseVersion: null,
          records: sections[i]!.students.map((studentId, j) => ({
            studentId,
            status: (j + i) % 17 === 0 ? 'absent' : 'present',
          })),
        },
      }),
    });
    results.push(r);
    expect(r.errors).toBe(0);
    expect(r.p95).toBeLessThan(ATTENDANCE_P95_MS);
  });

  it('fee deadline: a rush of counter payments and statements stays under 2 s at p95', async () => {
    const students = sections.flatMap((s) => s.students);
    const r = await runLoad({
      name: 'staging-fee-deadline',
      baseUrl: BASE!,
      headers: headers(),
      concurrency: CONCURRENCY,
      total: 3000,
      request: (i) =>
        i % 2 === 0
          ? {
              method: 'POST',
              path: `/v1/fees/students/${students[i % students.length]}/payments`,
              body: { amountMinor: 100, method: 'cash', idempotencyKey: `load-${runId}-${i}` },
            }
          : { method: 'GET', path: `/v1/fees/students/${pick(students, i)}` },
    });
    results.push(r);
    expect(r.errors).toBe(0);
    expect(r.p95).toBeLessThan(PAGE_P95_MS);
  });

  it('keeps the results', () => {
    if (process.env.LOAD_OUT)
      writeFileSync(
        process.env.LOAD_OUT,
        JSON.stringify(
          { ranAt: new Date().toISOString(), target: BASE, concurrency: CONCURRENCY, results },
          null,
          2,
        ) + '\n',
      );
  });
});

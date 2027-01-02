import { writeFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  api,
  mfaSession,
  type SchoolFixture,
  seedSchool,
  startWorld,
  type World,
} from '../src/harness';
import { type LoadResult, runLoad } from './runner';

/**
 * Peak days (requirements: pages under 2 s at p95, attendance saved under 1 s,
 * results publishing and payroll for 5,000 people as background jobs). One school
 * with 5,000 students in 125 sections and 5,000 staff, on one regional API.
 *
 * The API, the database and the load generator share this one machine, so the
 * numbers are a floor for production (several tasks, a dedicated database server)
 * and a regression check between releases. LOAD_OUT=<file> keeps the results.
 */
const STUDENTS = 5000;
const SECTION_SIZE = 40;
const CLASSES = 25;
const STAFF = 5000;
const CONCURRENCY = Number(process.env.LOAD_CONCURRENCY ?? 50);
const PAGE_P95_MS = 2000;
const ATTENDANCE_P95_MS = 1000;
/** Phase 14 exit criterion: a canteen counter sale answers in under a second at p95. */
const SALE_P95_MS = 1000;
const LUNCH_SALES = 1000;
const COUNTERS = 5;

const today = new Date().toISOString().slice(0, 10);
const addDays = (d: string, n: number) =>
  new Date(new Date(d).getTime() + n * 86_400_000).toISOString().slice(0, 10);

describe('Peak-day load (ADR 0015 section 5, ADR 0016 section 6)', () => {
  let world: World;
  let school: SchoolFixture;
  let owner: ReturnType<typeof api>;
  let headers: Record<string, string>;
  let base: string;
  const sections: { id: string; classId: string; students: string[] }[] = [];
  const results: (LoadResult | Record<string, unknown>)[] = [];

  beforeAll(async () => {
    world = await startWorld();
    school = await seedSchool(world.regions.in, 'loadschool', 'owner@loadschool.test');
    const token = (await mfaSession(world, school.ownerEmail, 'in')).token;
    owner = api(world, 'in', token, school.tenantId);
    headers = { authorization: `Bearer ${token}`, 'x-tenant-id': school.tenantId };
    base = world.regions.in.url;

    const seedStarted = Date.now();
    await world.regions.in.asSystem(school.tenantId, async (trx) => {
      const tenant_id = school.tenantId;
      for (let c = 0; c < CLASSES; c++) {
        const cls = await trx
          .insertInto('app.academic_group')
          .values({ tenant_id, branch_id: school.mainBranch, kind: 'class', name: `Load ${c + 1}` })
          .returning('id')
          .executeTakeFirstOrThrow();
        for (let s = 0; s < STUDENTS / CLASSES / SECTION_SIZE; s++) {
          const sec = await trx
            .insertInto('app.academic_group')
            .values({
              tenant_id,
              branch_id: school.mainBranch,
              kind: 'section',
              name: `Load ${c + 1}${String.fromCharCode(65 + s)}`,
              parent_id: cls.id,
            })
            .returning('id')
            .executeTakeFirstOrThrow();
          const made = await trx
            .insertInto('app.student')
            .values(
              Array.from({ length: SECTION_SIZE }, (_, i) => ({
                tenant_id,
                branch_id: school.mainBranch,
                group_id: sec.id,
                full_name: `Student ${c + 1}-${s}-${i}`,
              })),
            )
            .returning('id')
            .execute();
          sections.push({ id: sec.id, classId: cls.id, students: made.map((m) => m.id) });
        }
      }
      const staff: { id: string }[] = [];
      for (let i = 0; i < STAFF; i += 500)
        staff.push(
          ...(await trx
            .insertInto('app.staff')
            .values(
              Array.from({ length: Math.min(500, STAFF - i) }, (_, j) => ({
                tenant_id,
                branch_id: school.mainBranch,
                full_name: `Load Staff ${i + j}`,
                employee_no: `L${String(i + j).padStart(5, '0')}`,
              })),
            )
            .returning('id')
            .execute()),
        );
      const pay = (i: number) => 15_000_00 + ((i * 7919) % 150) * 1_000_00;
      for (let i = 0; i < staff.length; i += 500) {
        const chunk = staff.slice(i, i + 500);
        await trx
          .insertInto('app.pay_profile')
          .values(
            chunk.map((s, j) => ({
              staff_id: s.id,
              tenant_id,
              country: 'IN' as const,
              payee_name: `Load ${i + j}`,
              statutory: JSON.stringify({
                pfEnabled: true,
                pfOnFullBasic: false,
                esiEnabled: true,
                ptState: 'MH',
                taxRegime: 'new',
                panProvided: true,
              }),
              updated_at: new Date(),
            })),
          )
          .execute();
        await trx
          .insertInto('app.salary_structure')
          .values(
            chunk.map((s, j) => ({
              tenant_id,
              staff_id: s.id,
              effective_from: addDays(today, -60),
              currency: 'INR',
              lines: JSON.stringify([
                { code: 'BASIC', name: 'Basic', kind: 'earning', amountMinor: pay(i + j) / 2 },
                { code: 'HRA', name: 'HRA', kind: 'earning', amountMinor: pay(i + j) / 2 },
              ]),
              created_by_user_id: '00000000-0000-0000-0000-000000000001',
            })),
          )
          .execute();
      }
    });
    await owner
      .post('/v1/academic-years', {
        name: 'Load year',
        startsOn: addDays(today, -200),
        endsOn: addDays(today, 200),
        isCurrent: true,
      })
      .expect(201);
    await owner
      .patch('/v1/attendance/settings', { dailyLockTime: '23:59', periodLockMinutes: 10080 })
      .expect(200);
    results.push({
      name: 'seed',
      students: STUDENTS,
      staff: STAFF,
      seconds: (Date.now() - seedStarted) / 1000,
    });
  }, 900_000);

  afterAll(async () => {
    if (process.env.LOAD_OUT)
      writeFileSync(
        process.env.LOAD_OUT,
        JSON.stringify(
          { ranAt: new Date().toISOString(), concurrency: CONCURRENCY, results },
          null,
          2,
        ) + '\n',
      );
    await world?.close();
  });

  const pick = <T>(xs: T[], i: number) => xs[(i * 7919) % xs.length]!;

  it('results day: profiles and class lists stay under 2 s at p95', async () => {
    const students = sections.flatMap((s) => s.students);
    const r = await runLoad({
      name: 'results-day-reads',
      baseUrl: base,
      headers,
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

  it('morning attendance: registers save under 1 s at p95', async () => {
    // Production runs at least 3 API tasks (infra/terraform, api_min_tasks), so 50 teachers
    // pressing save together is about 17 at once per task: that share is the target.
    // The same 50 at once on this single process is kept as a stress figure.
    const save = (s: (typeof sections)[number]) => ({
      method: 'PUT' as const,
      path: '/v1/attendance/sessions',
      body: {
        kind: 'daily',
        groupId: s.id,
        date: today,
        baseVersion: 0,
        records: s.students.map((studentId, j) => ({
          studentId,
          status: j % 17 === 0 ? 'absent' : 'present',
        })),
      },
    });
    const half = Math.ceil(sections.length / 2);
    const perTask = await runLoad({
      name: 'attendance-save-per-task',
      baseUrl: base,
      headers,
      concurrency: Math.ceil(CONCURRENCY / 3),
      total: half,
      request: (i) => save(sections[i]!),
    });
    const burst = await runLoad({
      name: 'attendance-save-burst-one-process',
      baseUrl: base,
      headers,
      concurrency: CONCURRENCY,
      total: sections.length - half,
      request: (i) => save(sections[half + i]!),
    });
    results.push(perTask, burst);
    expect(perTask.errors).toBe(0);
    expect(burst.errors).toBe(0);
    expect(perTask.p95).toBeLessThan(ATTENDANCE_P95_MS);
  });

  it('fee deadline: invoices for 5,000 students, then a rush of counter payments and statements', async () => {
    const head = (await owner.post('/v1/fees/heads', { name: 'Tuition' }).expect(201)).body.id;
    const applyStarted = Date.now();
    const classes = [...new Set(sections.map((s) => s.classId))];
    let invoices = 0;
    for (const groupId of classes) {
      const s = await owner
        .post('/v1/fees/structures', {
          groupId,
          name: `Fees ${groupId.slice(0, 8)}`,
          instalments: [
            { name: 'Term 1', dueOn: today, lines: [{ headId: head, amountMinor: 1_500_000 }] },
          ],
        })
        .expect(201);
      invoices += (await owner.post(`/v1/fees/structures/${s.body.id}/apply`, {}).expect(201)).body
        .invoicesCreated as number;
    }
    expect(invoices).toBe(STUDENTS);
    results.push({
      name: 'fee-invoices-apply',
      invoices,
      seconds: (Date.now() - applyStarted) / 1000,
    });

    const students = sections.flatMap((s) => s.students);
    const r = await runLoad({
      name: 'fee-deadline',
      baseUrl: base,
      headers,
      concurrency: CONCURRENCY,
      total: 3000,
      request: (i) =>
        i % 2 === 0
          ? {
              method: 'POST',
              path: `/v1/fees/students/${students[i % students.length]}/payments`,
              body: {
                amountMinor: 500_000,
                method: 'cash',
                idempotencyKey: `load-${String(i).padStart(6, '0')}`,
              },
            }
          : { method: 'GET', path: `/v1/fees/students/${pick(students, i)}` },
    });
    results.push(r);
    expect(r.errors).toBe(0);
    expect(r.p95).toBeLessThan(PAGE_P95_MS);
  });

  it('lunch rush: 1,000 canteen sales across 5 counters stay under 1 s at p95', async () => {
    // The plan's figure is 1,000 sales in 20 minutes (under one a second). Here every
    // till sends its next sale the moment the last one answers, far harder than a real
    // queue, and the office and parents keep reading wallets at the same time.
    const students = sections.flatMap((s) => s.students).slice(0, LUNCH_SALES);
    const items: string[] = [];
    for (const [name, priceMinor] of [
      ['Lunch thali', 60_00],
      ['Idli plate', 30_00],
      ['Lassi', 25_00],
    ] as const)
      items.push(
        (
          await owner
            .post('/v1/canteen/items', {
              branchId: school.mainBranch,
              name,
              category: 'Meals',
              priceMinor,
              foodType: 'veg',
            })
            .expect(201)
        ).body.item.id as string,
      );
    const topups = await runLoad({
      name: 'canteen-morning-topups',
      baseUrl: base,
      headers,
      concurrency: COUNTERS,
      total: students.length,
      request: (i) => ({
        method: 'POST',
        path: '/v1/canteen/topups',
        body: {
          studentId: students[i],
          amountMinor: 500_00,
          method: 'cash',
          idempotencyKey: `load-topup-${i}`,
        },
      }),
    });
    results.push(topups);
    expect(topups.errors).toBe(0);

    // Two tills per counter; one in five requests is a wallet read from the office.
    const rush = await runLoad({
      name: 'canteen-lunch-rush',
      baseUrl: base,
      headers,
      concurrency: COUNTERS * 2,
      total: LUNCH_SALES + LUNCH_SALES / 4,
      request: (i) =>
        i % 5 === 4
          ? { method: 'GET', path: `/v1/canteen/wallets/for?studentId=${pick(students, i)}` }
          : {
              method: 'POST',
              path: '/v1/canteen/sales',
              body: {
                branchId: school.mainBranch,
                counter: `Counter ${(i % COUNTERS) + 1}`,
                studentId: students[i - Math.floor(i / 5)],
                payMethod: 'wallet',
                lines: [
                  { itemId: items[i % 3], quantity: 1 },
                  { itemId: items[(i + 1) % 3], quantity: 1 },
                ],
                idempotencyKey: `load-sale-${i}`,
              },
            },
    });
    results.push(rush);
    expect(rush.errors).toBe(0);
    expect(rush.p95).toBeLessThan(SALE_P95_MS);
    const check = await owner.post('/v1/canteen/reports/balance-check', {}).expect(200);
    expect(check.body.checks.every((c: { balanced: boolean }) => c.balanced)).toBe(true);
  });

  it('payroll for 5,000 staff runs in the background and the API stays fast meanwhile', async () => {
    const month = today.slice(0, 7);
    const run = (await owner.post('/v1/payroll/runs', { month }).expect(201)).body.id;
    const started = Date.now();
    const c = await owner.post(`/v1/payroll/runs/${run}/compute`).expect(202);
    const accepted = Date.now() - started;
    // While it computes, people keep using the app.
    const during = await runLoad({
      name: 'reads-during-payroll',
      baseUrl: base,
      headers,
      concurrency: CONCURRENCY,
      total: 1000,
      request: (i) => ({ method: 'GET', path: `/v1/students?groupId=${pick(sections, i).id}` }),
    });
    await world.regions.in.jobs.idle();
    const took = (Date.now() - started) / 1000;
    const r = await owner.get(`/v1/payroll/runs/${run}`).expect(200);
    expect(r.body.run.status).toBe('computed');
    expect(r.body.run.staffCount).toBeGreaterThanOrEqual(STAFF);
    results.push({
      name: 'payroll-5000',
      acceptedMs: accepted,
      jobId: c.body.jobId,
      seconds: took,
    });
    results.push(during);
    expect(accepted).toBeLessThan(PAGE_P95_MS);
    expect(during.errors).toBe(0);
    expect(during.p95).toBeLessThan(PAGE_P95_MS);
  });
});

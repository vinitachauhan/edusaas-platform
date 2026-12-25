import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  employedDays,
  indiaProfile,
  lopDays,
  monthPeriod,
  pfWage,
  prorate,
  salaryLines,
  simulateIndia,
  ZERO_YTD,
  type PayslipLine,
  type StatLine,
} from '@edusaas/payroll';
import { TenantResolver } from '../../../apps/api/src/tenancy/tenant-resolver.service';
import {
  api,
  mfaSession,
  otpLogin,
  regionSession,
  type SchoolFixture,
  seedSchool,
  startWorld,
  type World,
} from '../src/harness';

type Client = ReturnType<typeof api>;

const TZ = 'Asia/Kolkata';
const DAY = 86_400_000;
const todayIn = (tz: string) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
const minuteIn = (tz: string) => {
  const p = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date());
  const get = (t: string) => Number(p.find((x) => x.type === t)!.value);
  return get('hour') * 60 + get('minute');
};
const addDays = (d: string, n: number) =>
  new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const prevMonthStart = (d: string) => {
  const [y, m] = d.split('-').map(Number) as [number, number];
  return m === 1 ? `${y - 1}-12-01` : `${y}-${String(m - 1).padStart(2, '0')}-01`;
};

const FENCE = { latitude: 19.076, longitude: 72.8777 };
const BULK = 500;

const MEERA_LINES = [
  { code: 'BASIC', name: 'Basic', kind: 'earning', amountMinor: 30_000_00 },
  { code: 'HRA', name: 'House rent allowance', kind: 'earning', amountMinor: 15_000_00 },
  {
    code: 'CONVEY',
    name: 'Conveyance',
    kind: 'earning',
    amountMinor: 1_600_00,
    prorate: false,
    taxable: false,
  },
  { code: 'CANTEEN', name: 'Canteen', kind: 'deduction', amountMinor: 500_00 },
];

/**
 * Phase 11 (ADR 0013): staff check-in with shifts and geofences, manual marks, leave with
 * balances and the substitution hook, pay profiles and structures, and the monthly
 * payroll run: 500 staff computed in the background, statutory figures exactly as the
 * provider returned them, approval by a second person, and payouts through the ledger.
 */
describe('Phase 11: HR, staff attendance and payroll', () => {
  let world: World;
  let school: SchoolFixture;
  let owner: Client;
  let meera: Client; // subject teacher + self-service
  let priya: Client; // principal, main branch: approves leave, arranges cover
  let ravi: Client; // accountant, tenant-wide: approves the run
  const today = todayIn(TZ);
  const period = prevMonthStart(today);
  const ids = {} as Record<string, string>;

  const sys = <T>(fn: Parameters<World['regions']['in']['asSystem']>[1]) =>
    world.regions.in.asSystem(school.tenantId, fn) as Promise<T>;

  async function member(email: string, staffId: string, roleKey: string, scope: object) {
    await owner
      .post(`/v1/staff/${staffId}/invite`, {
        roleId: school.roleIds[roleKey],
        scope,
        identifier: email,
      })
      .expect(201);
    // Principal and accountant roles need MFA.
    const token =
      roleKey === 'subject_teacher'
        ? await regionSession(world, await otpLogin(world, email), 'in')
        : (await mfaSession(world, email, 'in')).token;
    const client = api(world, 'in', token, school.tenantId);
    const m = await sys<{ membership_id: string }>((trx) =>
      trx
        .selectFrom('app.staff')
        .select('membership_id')
        .where('id', '=', staffId)
        .executeTakeFirstOrThrow(),
    );
    // Every staff member also has self-service (own check-in, leave and payslips).
    await sys((trx) =>
      trx
        .insertInto('app.role_assignment')
        .values({
          tenant_id: school.tenantId,
          membership_id: m.membership_id,
          role_id: school.roleIds.staff_self_service!,
          scope_type: 'self',
        })
        .execute(),
    );
    ids[`${staffId}:member`] = m.membership_id;
    return client;
  }

  const staff = async (fullName: string, email: string, branchId = school.mainBranch) =>
    (
      await owner
        .post('/v1/staff', { fullName, email, branchId, subjectIds: [school.maths] })
        .expect(201)
    ).body.id as string;

  const notes = (kind: string, membershipId: string) =>
    sys<{ params: Record<string, string> }[]>((trx) =>
      trx
        .selectFrom('app.notification')
        .select('params')
        .where('kind', '=', kind as never)
        .where('channel', '=', 'in_app')
        .where('membership_id', '=', membershipId)
        .execute(),
    );

  const balanceOf = async (key: string) => {
    const rows = await sys<{ amount: string | null }[]>((trx) =>
      trx
        .selectFrom('app.ledger_posting as p')
        .innerJoin('app.ledger_account as a', 'a.id', 'p.account_id')
        .select((eb) => eb.fn.sum<string>('p.amount_minor').as('amount'))
        .where('a.key', '=', key)
        .execute(),
    );
    return Number(rows[0]?.amount ?? 0);
  };

  beforeAll(async () => {
    world = await startWorld();
    school = await seedSchool(world.regions.in, 'p11school', 'owner@p11school.test');
    owner = api(
      world,
      'in',
      (await mfaSession(world, school.ownerEmail, 'in')).token,
      school.tenantId,
    );
    await sys((trx) =>
      trx
        .updateTable('app.branch')
        .set({ working_days: [1, 2, 3, 4, 5, 6, 7] })
        .execute(),
    );
    await owner
      .post('/v1/academic-years', {
        name: 'This year',
        startsOn: addDays(today, -400),
        endsOn: addDays(today, 200),
        isCurrent: true,
      })
      .expect(201);
    const bells = await owner
      .post('/v1/bell-schedules', {
        branchId: school.mainBranch,
        name: 'Every day',
        days: [1, 2, 3, 4, 5, 6, 7],
      })
      .expect(201);
    await owner
      .put(`/v1/bell-schedules/${bells.body.id}/periods`, {
        periods: [{ name: 'Period 1', startsAt: '08:00', endsAt: '08:45' }],
      })
      .expect(200);
    const sched = await owner.get(`/v1/bell-schedules?branchId=${school.mainBranch}`).expect(200);
    const periodId = sched.body[0].periods[0].id as string;
    ids.meera = await staff('Meera Iyer', 'meera@p11school.test');
    ids.sunil = await staff('Sunil Das', 'sunil@p11school.test');
    ids.priya = await staff('Priya Nair', 'priya@p11school.test');
    ids.ravi = await staff('Ravi Kumar', 'ravi@p11school.test');
    meera = await member('meera@p11school.test', ids.meera, 'subject_teacher', {
      type: 'subject_in_group',
      groupId: school.section8A,
      subjectId: school.maths,
    });
    priya = await member('priya@p11school.test', ids.priya, 'principal', {
      type: 'branch',
      branchId: school.mainBranch,
    });
    ravi = await member('ravi@p11school.test', ids.ravi, 'accountant', { type: 'tenant' });
    // Meera teaches 8A every day, so any leave of hers needs cover.
    for (let weekday = 1; weekday <= 7; weekday++)
      await owner
        .post('/v1/timetable/slots', {
          groupId: school.section8A,
          weekday,
          periodId,
          subjectId: school.maths,
          staffId: ids.meera,
        })
        .expect(201);
  }, 120_000);
  afterAll(async () => {
    await world?.close();
  });

  describe('plan gate', () => {
    it('HR and payroll are Enterprise modules', async () => {
      const resolver = world.regions.in.app.get(TenantResolver);
      await sys((trx) =>
        trx
          .updateTable('app.tenant')
          .set({ enabled_modules: ['core', 'people', 'attendance', 'fees', 'timetable'] })
          .execute(),
      );
      resolver.invalidate(school.tenantId);
      try {
        expect((await meera.get('/v1/hr/me').expect(403)).body.error.code).toBe(
          'module_not_in_plan',
        );
        expect((await owner.get('/v1/payroll/runs').expect(403)).body.error.code).toBe(
          'module_not_in_plan',
        );
      } finally {
        await sys((trx) => trx.updateTable('app.tenant').set({ enabled_modules: null }).execute());
        resolver.invalidate(school.tenantId);
      }
    });
  });

  describe('staff attendance', () => {
    it('sets up a shift and a required geofence', async () => {
      await owner
        .put('/v1/hr/settings', { leaveYearStartMonth: 4, latesPerHalfDay: 3, absentIsLop: true })
        .expect(200);
      ids.shift = (
        await owner
          .post('/v1/hr/shifts', {
            branchId: school.mainBranch,
            name: 'Day',
            startsAt: '09:00',
            endsAt: '17:00',
            graceMinutes: 10,
            fullDayMinutes: 480,
          })
          .expect(201)
      ).body.id;
      await owner
        .post('/v1/hr/shifts', {
          branchId: school.mainBranch,
          name: 'Day',
          startsAt: '09:00',
          endsAt: '17:00',
        })
        .expect(409);
      await owner.put(`/v1/hr/staff/${ids.meera}/shift`, { shiftId: ids.shift }).expect(200);
      await owner
        .put(`/v1/hr/branches/${school.mainBranch}/geofence`, {
          ...FENCE,
          radiusM: 100,
          mode: 'require',
        })
        .expect(200);
      const s = await owner.get('/v1/hr/settings').expect(200);
      expect(s.body.settings).toEqual({
        leaveYearStartMonth: 4,
        latesPerHalfDay: 3,
        absentIsLop: true,
      });
      expect(s.body.shifts).toHaveLength(1);
    });

    it('checks in at the branch only, on server time, with late minutes from the shift', async () => {
      expect((await meera.post('/v1/hr/check-in', {}).expect(400)).body.error.code).toBe(
        'location_required',
      );
      const far = await meera
        .post('/v1/hr/check-in', {
          location: { latitude: FENCE.latitude + 0.01, longitude: FENCE.longitude, accuracyM: 10 },
        })
        .expect(403);
      expect(far.body.error.code).toBe('outside_geofence');
      // 33 m away with 10 m accuracy: inside a 100 m fence.
      const minute = minuteIn(TZ);
      const ok = await meera
        .post('/v1/hr/check-in', {
          location: {
            latitude: FENCE.latitude + 0.0003,
            longitude: FENCE.longitude,
            accuracyM: 10,
          },
        })
        .expect(200);
      const late = minute - 540 > 10;
      expect(ok.body.status).toBe(late ? 'late' : 'present');
      if (late) expect(Math.abs(ok.body.lateMinutes - (minute - 540))).toBeLessThanOrEqual(1);
      expect(ok.body.outsideGeofence).toBe(false);
      expect(ok.body.distanceM).toBeGreaterThan(20);
      expect(Math.abs(Date.parse(ok.body.checkInAt) - Date.now())).toBeLessThan(60_000);
      expect(
        (await meera.post('/v1/hr/check-in', { location: { ...FENCE, accuracyM: 5 } }).expect(409))
          .body.error.code,
      ).toBe('already_marked');
    });

    it('checking out early makes a half day', async () => {
      const out = await meera
        .post('/v1/hr/check-out', { location: { ...FENCE, accuracyM: 5 } })
        .expect(200);
      expect(out.body.status).toBe('half_day');
      expect(out.body.workedMinutes).toBeLessThan(480);
      await meera.post('/v1/hr/check-out', {}).expect(409);
      const me = await meera.get('/v1/hr/me').expect(200);
      expect(me.body.today.record.status).toBe('half_day');
      expect(me.body.today.canCheckIn).toBe(false);
      expect(me.body.geofence).toEqual({ mode: 'require', radiusM: 100 });
    });

    it('manual marks are someone else’s, audited, and shown on the register', async () => {
      const yesterday = addDays(today, -1);
      const self = await meera.put('/v1/hr/attendance', {
        date: yesterday,
        entries: [{ staffId: ids.meera, status: 'present' }],
      });
      expect(self.status).toBe(403);
      await owner
        .put('/v1/hr/attendance', {
          date: addDays(today, 1),
          entries: [{ staffId: ids.sunil, status: 'present' }],
        })
        .expect(400);
      const r = await owner
        .put('/v1/hr/attendance', {
          date: yesterday,
          entries: [{ staffId: ids.sunil, status: 'absent', note: 'Unwell' }],
        })
        .expect(200);
      expect(r.body.saved).toBe(1);
      const reg = await priya.get(`/v1/hr/attendance?date=${yesterday}`).expect(200);
      const sunil = reg.body.staff.find((s: { staffId: string }) => s.staffId === ids.sunil);
      expect(sunil.record).toMatchObject({ status: 'absent', source: 'manual', note: 'Unwell' });
      // Meera sees only herself.
      const mine = await meera.get(`/v1/hr/attendance?date=${yesterday}`).expect(200);
      expect(mine.body.staff.map((s: { staffId: string }) => s.staffId)).toEqual([ids.meera]);
      const audit = await sys<{ action: string }[]>((trx) =>
        trx
          .selectFrom('app.audit_log')
          .select('action')
          .where('action', '=', 'hr.attendance_marked')
          .execute(),
      );
      expect(audit).toHaveLength(1);
    });
  });

  describe('leave', () => {
    it('sets up paid and unpaid leave types', async () => {
      ids.cl = (
        await owner
          .post('/v1/hr/leave/types', {
            code: 'CL',
            name: 'Casual leave',
            paid: true,
            annualDays: 12,
            carryForwardMax: 5,
          })
          .expect(201)
      ).body.id;
      ids.lwp = (
        await owner
          .post('/v1/hr/leave/types', {
            code: 'LWP',
            name: 'Leave without pay',
            paid: false,
            annualDays: 0,
            carryForwardMax: 0,
          })
          .expect(201)
      ).body.id;
      await owner
        .post('/v1/hr/leave/types', {
          code: 'BAD',
          name: 'Unpaid with days',
          paid: false,
          annualDays: 3,
          carryForwardMax: 0,
        })
        .expect(400);
      const me = await meera.get('/v1/hr/me').expect(200);
      const cl = me.body.balances.find((b: { code: string }) => b.code === 'CL');
      expect(cl).toMatchObject({ granted: 12, used: 0, available: 12 });
    });

    it('requests check the balance and overlaps, and approvers in scope are told', async () => {
      const from = addDays(today, 1);
      const to = addDays(today, 3);
      const r = await meera
        .post('/v1/hr/leave/requests', {
          leaveTypeId: ids.cl,
          startsOn: from,
          endsOn: to,
          reason: 'Family',
        })
        .expect(201);
      ids.clRequest = r.body.id;
      expect(r.body.days).toBe(3);
      expect(
        (
          await meera
            .post('/v1/hr/leave/requests', { leaveTypeId: ids.cl, startsOn: to, endsOn: to })
            .expect(409)
        ).body.error.code,
      ).toBe('leave_overlap');
      const big = await meera
        .post('/v1/hr/leave/requests', {
          leaveTypeId: ids.cl,
          startsOn: addDays(today, 10),
          endsOn: addDays(today, 19),
        })
        .expect(409);
      // 12 granted, 3 pending.
      expect(big.body.error.code).toBe('insufficient_balance');
      const told = await notes('leave_requested', ids[`${ids.priya}:member`]!);
      expect(told).toHaveLength(1);
      expect(told[0]!.params).toMatchObject({ staff: 'Meera Iyer', days: '3' });
      expect(await notes('leave_requested', ids[`${ids.meera}:member`]!)).toHaveLength(0);
    });

    it('approval locks the balance, writes on-leave days and asks for cover', async () => {
      await meera.post(`/v1/hr/leave/requests/${ids.clRequest}/approve`, {}).expect(403);
      const list = await priya.get('/v1/hr/leave/requests').expect(200);
      expect(list.body.requests.map((x: { id: string }) => x.id)).toContain(ids.clRequest);
      const ok = await priya
        .post(`/v1/hr/leave/requests/${ids.clRequest}/approve`, { note: 'OK' })
        .expect(200);
      expect(ok.body.lessonsAffected).toBe(3);
      await priya.post(`/v1/hr/leave/requests/${ids.clRequest}/approve`, {}).expect(409);
      const days = await sys<{ on_date: string; status: string; source: string }[]>((trx) =>
        trx
          .selectFrom('app.staff_attendance')
          .select(['on_date', 'status', 'source'])
          .where('staff_id', '=', ids.meera!)
          .where('leave_request_id', '=', ids.clRequest!)
          .orderBy('on_date')
          .execute(),
      );
      expect(days.map((d) => d.on_date)).toEqual([
        addDays(today, 1),
        addDays(today, 2),
        addDays(today, 3),
      ]);
      expect(days.every((d) => d.status === 'on_leave' && d.source === 'leave')).toBe(true);
      const me = await meera.get('/v1/hr/me').expect(200);
      expect(me.body.balances.find((b: { code: string }) => b.code === 'CL')).toMatchObject({
        used: 3,
        available: 9,
      });
      expect(await notes('leave_decided', ids[`${ids.meera}:member`]!)).toHaveLength(1);
      expect(await notes('cover_needed', ids[`${ids.priya}:member`]!)).toHaveLength(1);
    });

    it('cover: the person on leave is listed and never suggested', async () => {
      const date = addDays(today, 2);
      const away = await priya.get(`/v1/substitutions/away?date=${date}`).expect(200);
      expect(away.body.staff).toEqual([
        { staffId: ids.meera, name: 'Meera Iyer', lessons: 1, uncovered: 1 },
      ]);
      const needs = await priya
        .get(`/v1/substitutions/needs?staffId=${ids.meera}&date=${date}`)
        .expect(200);
      const slotId = needs.body.lessons[0].slot.id as string;
      const sug = await priya
        .get(`/v1/substitutions/suggest?slotId=${slotId}&date=${date}`)
        .expect(200);
      const suggested = sug.body.suggestions.map((s: { staffId: string }) => s.staffId);
      expect(suggested).not.toContain(ids.meera);
      // Only staff with an account are suggested (Sunil has none).
      expect(suggested).toContain(ids.priya);
    });

    it('approved leave is cancelled by an approver, which restores the balance', async () => {
      expect(
        (await meera.post(`/v1/hr/leave/requests/${ids.clRequest}/cancel`).expect(403)).body.error
          .code,
      ).toBe('approver_required');
      await priya.post(`/v1/hr/leave/requests/${ids.clRequest}/cancel`).expect(200);
      const me = await meera.get('/v1/hr/me').expect(200);
      expect(me.body.balances.find((b: { code: string }) => b.code === 'CL')).toMatchObject({
        used: 0,
        available: 12,
      });
      const left = await sys<unknown[]>((trx) =>
        trx
          .selectFrom('app.staff_attendance')
          .select('id')
          .where('leave_request_id', '=', ids.clRequest!)
          .execute(),
      );
      expect(left).toHaveLength(0);
    });

    it('unpaid leave last month becomes loss of pay', async () => {
      const r = await meera
        .post('/v1/hr/leave/requests', {
          leaveTypeId: ids.lwp,
          startsOn: addDays(period, 9),
          endsOn: addDays(period, 10),
        })
        .expect(201);
      await priya.post(`/v1/hr/leave/requests/${r.body.id}/approve`, {}).expect(200);
      const half = await meera
        .post('/v1/hr/leave/requests', {
          leaveTypeId: ids.lwp,
          startsOn: addDays(period, 14),
          endsOn: addDays(period, 14),
          halfDay: true,
        })
        .expect(201);
      expect(half.body.days).toBe(0.5);
      await priya.post(`/v1/hr/leave/requests/${half.body.id}/approve`, {}).expect(200);
      // A manual mark does not overwrite the leave day.
      const skip = await owner
        .put('/v1/hr/attendance', {
          date: addDays(period, 9),
          entries: [{ staffId: ids.meera, status: 'present' }],
        })
        .expect(200);
      expect(skip.body.skipped).toEqual([{ staffId: ids.meera, reason: 'on_leave' }]);
    });
  });

  describe('pay set-up', () => {
    it('stores the account encrypted and returns only its last four', async () => {
      await meera.put(`/v1/payroll/staff/${ids.meera}/profile`, {}).expect(403);
      const statutory = {
        pfEnabled: true,
        esiEnabled: true,
        ptState: 'MH',
        taxRegime: 'new',
        panProvided: true,
      };
      const res = await owner
        .put(`/v1/payroll/staff/${ids.meera}/profile`, {
          payeeName: 'Meera Iyer',
          account: 'HDFC0001234:50100123456789',
          payMode: 'bypass',
          statutory,
        })
        .expect(200);
      expect(res.body.accountLast4).toBe('6789');
      const view = await owner.get(`/v1/payroll/staff/${ids.meera}`).expect(200);
      expect(JSON.stringify(view.body)).not.toContain('50100123456789');
      const row = await sys<{ payee_account_enc: string }>((trx) =>
        trx
          .selectFrom('app.pay_profile')
          .select('payee_account_enc')
          .where('staff_id', '=', ids.meera!)
          .executeTakeFirstOrThrow(),
      );
      expect(row.payee_account_enc).not.toContain('50100123456789');
      await owner
        .put(`/v1/payroll/staff/${ids.meera}/profile`, {
          payeeName: 'Meera Iyer',
          payMode: 'bypass',
          statutory: { ptState: 'MH', taxRegime: 'flat' },
        })
        .expect(400);
    });

    it('structures are versions: BASIC required in India, never edited', async () => {
      const noBasic = await owner
        .post(`/v1/payroll/staff/${ids.meera}/structures`, {
          effectiveFrom: period,
          lines: [{ code: 'HRA', name: 'HRA', kind: 'earning', amountMinor: 100_00 }],
        })
        .expect(400);
      expect(noBasic.body.error.code).toBe('basic_required');
      ids.structure = (
        await owner
          .post(`/v1/payroll/staff/${ids.meera}/structures`, {
            effectiveFrom: period,
            lines: MEERA_LINES,
          })
          .expect(201)
      ).body.id;
      await owner
        .post(`/v1/payroll/staff/${ids.meera}/structures`, {
          effectiveFrom: period,
          lines: MEERA_LINES,
        })
        .expect(409);
      await expect(
        sys((trx) =>
          trx
            .updateTable('app.salary_structure')
            .set({ note: 'edited' })
            .where('id', '=', ids.structure!)
            .execute(),
        ),
      ).rejects.toThrow(/permission denied/);
    });
  });

  describe(`the monthly run (${BULK} staff)`, () => {
    let runTookMs = 0;

    beforeAll(async () => {
      // 500 staff with varied pay: some under the ESI ceiling, some taxed, some without a PAN.
      await sys(async (trx) => {
        const rows = Array.from({ length: BULK }, (_, i) => ({
          tenant_id: school.tenantId,
          branch_id: i % 5 === 0 ? school.northBranch : school.mainBranch,
          full_name: `Bulk Staff ${String(i).padStart(3, '0')}`,
          employee_no: `B${String(i).padStart(4, '0')}`,
          joined_on: i === 7 ? addDays(period, 15) : null,
        }));
        const made: { id: string }[] = [];
        for (let i = 0; i < rows.length; i += 250)
          made.push(
            ...(await trx
              .insertInto('app.staff')
              .values(rows.slice(i, i + 250))
              .returning('id')
              .execute()),
          );
        // A few senior salaries, so income tax is withheld even with no earlier months on file.
        const pay = (i: number) =>
          12_000_00 + ((i * 7919) % 180) * 1_000_00 + (i % 50 === 0 ? 400_000_00 : 0);
        await trx
          .insertInto('app.pay_profile')
          .values(
            made.map((s, i) => ({
              staff_id: s.id,
              tenant_id: school.tenantId,
              country: 'IN' as const,
              payee_name: `Bulk ${i}`,
              statutory: JSON.stringify({
                pfEnabled: i % 4 !== 0,
                pfOnFullBasic: i % 9 === 0,
                esiEnabled: true,
                ptState: ['MH', 'KA', 'WB', 'NONE'][i % 4],
                taxRegime: 'new',
                panProvided: i % 23 !== 0,
              }),
              updated_at: new Date(),
            })),
          )
          .execute();
        await trx
          .insertInto('app.salary_structure')
          .values(
            made.map((s, i) => ({
              tenant_id: school.tenantId,
              staff_id: s.id,
              effective_from: addDays(period, -60),
              currency: 'INR',
              lines: JSON.stringify([
                {
                  code: 'BASIC',
                  name: 'Basic',
                  kind: 'earning',
                  amountMinor: Math.round(pay(i) * 0.5),
                },
                {
                  code: 'HRA',
                  name: 'HRA',
                  kind: 'earning',
                  amountMinor: Math.round(pay(i) * 0.3),
                },
                {
                  code: 'SPECIAL',
                  name: 'Special allowance',
                  kind: 'earning',
                  amountMinor: pay(i) - Math.round(pay(i) * 0.5) - Math.round(pay(i) * 0.3),
                },
              ]),
              created_by_user_id: '00000000-0000-0000-0000-000000000001',
            })),
          )
          .execute();
        ids.bulk7 = made[7]!.id;
      });
    }, 120_000);

    it('computes in the background', async () => {
      await meera.post('/v1/payroll/runs', { month: period.slice(0, 7) }).expect(403);
      ids.run = (
        await owner.post('/v1/payroll/runs', { month: period.slice(0, 7) }).expect(201)
      ).body.id;
      await owner.post('/v1/payroll/runs', { month: period.slice(0, 7) }).expect(409);
      const started = Date.now();
      const c = await owner.post(`/v1/payroll/runs/${ids.run}/compute`).expect(202);
      // The request returns before the work is done.
      expect(c.body.status).toBe('computing');
      await world.regions.in.jobs.idle();
      runTookMs = Date.now() - started;
      const r = await owner.get(`/v1/payroll/runs/${ids.run}`).expect(200);
      expect(r.body.run.status).toBe('computed');
      expect(r.body.run.provider).toBe('simulated');
      // 500 bulk + Meera; Sunil, Priya and Ravi have no structure.
      expect(r.body.run.staffCount).toBe(BULK + 1);
      const reasons = r.body.exceptions.map((e: { staffId: string; reason: string }) => [
        e.staffId,
        e.reason,
      ]);
      expect(reasons).toEqual(
        expect.arrayContaining([
          [ids.sunil, 'no_structure'],
          [ids.priya, 'no_structure'],
          [ids.ravi, 'no_structure'],
        ]),
      );
      const job = await sys<{ result: { providerCalls: number; payslips: number } }>((trx) =>
        trx
          .selectFrom('app.data_job')
          .select('result')
          .where('id', '=', c.body.jobId)
          .executeTakeFirstOrThrow(),
      );
      expect(job.result.payslips).toBe(BULK + 1);
      expect(job.result.providerCalls).toBe(Math.ceil((BULK + 1) / 100));
      expect(runTookMs).toBeLessThan(60_000);
      console.log(`[phase11] payroll run for ${BULK + 1} staff took ${runTookMs} ms`);
    }, 120_000);

    it('every statutory figure matches the provider rules, line by line', async () => {
      const slips = await sys<
        {
          staff_id: string;
          lines: PayslipLine[];
          statutory: { employee: StatLine[]; employer: StatLine[] };
          gross_minor: string;
          statutory_minor: string;
          other_deductions_minor: string;
          net_minor: string;
          lop_days: string;
          payable_days: string;
        }[]
      >((trx) =>
        trx.selectFrom('app.payslip').selectAll().where('run_id', '=', ids.run!).execute(),
      );
      expect(slips).toHaveLength(BULK + 1);
      const structures = await sys<{ staff_id: string; lines: unknown }[]>((trx) =>
        trx.selectFrom('app.salary_structure').select(['staff_id', 'lines']).execute(),
      );
      const profiles = await sys<{ staff_id: string; statutory: unknown }[]>((trx) =>
        trx.selectFrom('app.pay_profile').select(['staff_id', 'statutory']).execute(),
      );
      const joined = await sys<{ id: string; joined_on: string | null }[]>((trx) =>
        trx.selectFrom('app.staff').select(['id', 'joined_on']).execute(),
      );
      let checked = 0;
      for (const s of slips) {
        const lop =
          s.staff_id === ids.meera
            ? lopDays({
                absentDays: 0,
                halfDays: 0,
                lateMarks: 0,
                unpaidLeaveDays: 2.5,
                latesPerHalfDay: 3,
                absentIsLop: true,
              })
            : 0;
        const p = prorate(
          salaryLines.parse(structures.find((x) => x.staff_id === s.staff_id)!.lines),
          period,
          employedDays(period, joined.find((j) => j.id === s.staff_id)!.joined_on, null),
          lop,
        );
        const expected = simulateIndia(
          {
            ref: s.staff_id,
            earnings: p.earnings.map((e) => ({
              code: e.code,
              name: e.name,
              amountMinor: e.amountMinor,
              taxable: e.taxable,
            })),
            pfWageMinor: pfWage(p),
            profile: indiaProfile.parse(profiles.find((x) => x.staff_id === s.staff_id)!.statutory),
            ytd: ZERO_YTD,
          },
          period,
        );
        expect(s.statutory.employee).toEqual(expected.employee);
        expect(s.statutory.employer).toEqual(expected.employer);
        const sum = (k: PayslipLine['kind']) =>
          s.lines.filter((l) => l.kind === k).reduce((a, l) => a + l.amountMinor, 0);
        expect(Number(s.gross_minor)).toBe(sum('earning'));
        expect(Number(s.statutory_minor)).toBe(sum('statutory'));
        expect(Number(s.statutory_minor)).toBe(
          expected.employee.reduce((a, l) => a + l.amountMinor, 0),
        );
        expect(Number(s.net_minor)).toBe(
          Number(s.gross_minor) - Number(s.statutory_minor) - Number(s.other_deductions_minor),
        );
        checked++;
      }
      expect(checked).toBe(BULK + 1);
      const m = slips.find((s) => s.staff_id === ids.meera)!;
      expect(Number(m.lop_days)).toBe(2.5);
      expect(Number(m.other_deductions_minor)).toBe(500_00);
      const days = monthPeriod(period).days;
      expect(Number(m.payable_days)).toBe(days - 2.5);
      // The fixed conveyance line is not prorated.
      expect(m.lines.find((l) => l.code === 'CONVEY')!.amountMinor).toBe(1_600_00);
      expect(m.lines.find((l) => l.code === 'BASIC')!.amountMinor).toBe(
        Math.round((30_000_00 * (days - 2.5)) / days),
      );
      // Joined on the 16th: half a month or so.
      const late = slips.find((s) => s.staff_id === ids.bulk7)!;
      expect(Number(late.payable_days)).toBe(days - 15);
      // Every kind of statutory line appears somewhere in 501 payslips.
      const codes = new Set(
        slips.flatMap((s) => [...s.statutory.employee, ...s.statutory.employer].map((l) => l.code)),
      );
      for (const c of ['PF_EE', 'PF_ER_EPF', 'PF_ER_EPS', 'ESI_EE', 'ESI_ER', 'PT', 'TDS'])
        expect(codes).toContain(c);
    });

    it('the database guards the figures', async () => {
      const slip = await sys<{ id: string }>((trx) =>
        trx
          .selectFrom('app.payslip')
          .select('id')
          .where('run_id', '=', ids.run!)
          .where('staff_id', '=', ids.meera!)
          .executeTakeFirstOrThrow(),
      );
      await expect(
        sys((trx) =>
          trx.updateTable('app.payslip').set({ net_minor: 1 }).where('id', '=', slip.id).execute(),
        ),
      ).rejects.toThrow(/payslip_net|check/);
    });

    it('approval is by a second person, and posts one balanced accrual', async () => {
      const same = await owner.post(`/v1/payroll/runs/${ids.run}/approve`).expect(403);
      expect(same.body.error.code).toBe('same_person');
      const view = await ravi.get(`/v1/payroll/runs/${ids.run}`).expect(200);
      expect(view.body.can.approve).toBe(true);
      await ravi.post(`/v1/payroll/runs/${ids.run}/approve`).expect(200);
      await ravi.post(`/v1/payroll/runs/${ids.run}/approve`).expect(409);
      const r = (await ravi.get(`/v1/payroll/runs/${ids.run}`).expect(200)).body.run;
      expect(await balanceOf('salary_expense')).toBe(r.grossMinor);
      expect(await balanceOf('payroll_employer')).toBe(r.employerMinor);
      expect(await balanceOf('salary_payable')).toBe(-r.netMinor);
      expect(await balanceOf('payroll_deductions_payable')).toBe(-r.otherDeductionsMinor);
      const statutory =
        (await balanceOf('statutory_payable:PF')) +
        (await balanceOf('statutory_payable:ESI')) +
        (await balanceOf('statutory_payable:PT')) +
        (await balanceOf('statutory_payable:TDS'));
      expect(-statutory).toBe(r.statutoryMinor + r.employerMinor);
      expect(await notes('payslip_ready', ids[`${ids.meera}:member`]!)).toHaveLength(1);
      // A final payslip cannot change or go.
      await expect(
        sys((trx) =>
          trx
            .deleteFrom('app.payslip')
            .where('run_id', '=', ids.run!)
            .where('staff_id', '=', ids.meera!)
            .execute(),
        ),
      ).rejects.toThrow(/final/i);
    });

    it('nobody is paid twice for a month, however runs overlap', async () => {
      const branchRun = (
        await owner
          .post('/v1/payroll/runs', { month: period.slice(0, 7), branchId: school.mainBranch })
          .expect(201)
      ).body.id;
      await owner.post(`/v1/payroll/runs/${branchRun}/compute`).expect(202);
      await world.regions.in.jobs.idle();
      const r = await owner.get(`/v1/payroll/runs/${branchRun}`).expect(200);
      expect(r.body.run.staffCount).toBe(0);
      expect(
        r.body.exceptions.filter((e: { reason: string }) => e.reason === 'already_paid').length,
      ).toBeGreaterThan(400);
      await owner.post(`/v1/payroll/runs/${branchRun}/cancel`).expect(200);
    });

    it('paying lands every payout in the ledger and settles the run', async () => {
      await meera.post(`/v1/payroll/runs/${ids.run}/pay`).expect(403);
      const pay = await ravi.post(`/v1/payroll/runs/${ids.run}/pay`).expect(200);
      expect(pay.body.status).toBe('paid');
      expect(pay.body.payouts).toBe(BULK + 1);
      await ravi.post(`/v1/payroll/runs/${ids.run}/pay`).expect(409);
      const r = (await ravi.get(`/v1/payroll/runs/${ids.run}`).expect(200)).body;
      expect(r.run.status).toBe('paid');
      expect(
        r.payslips.every((s: { payout: { status: string } }) => s.payout.status === 'paid'),
      ).toBe(true);
      // Net pay payable is cleared; the bank paid the net.
      expect(await balanceOf('salary_payable')).toBe(0);
      expect(await balanceOf('bank')).toBe(-r.run.netMinor);
      const payouts = await sys<{ n: string; s: string }[]>((trx) =>
        trx
          .selectFrom('app.payout')
          .select((eb) => [
            eb.fn.countAll<string>().as('n'),
            eb.fn.sum<string>('amount_minor').as('s'),
          ])
          .where('purpose', '=', 'salary')
          .execute(),
      );
      expect(Number(payouts[0]!.n)).toBe(BULK + 1);
      expect(Number(payouts[0]!.s)).toBe(r.run.netMinor);
      // A second live payout for the same payslip is refused by the database.
      const p = await sys<Record<string, unknown>>((trx) =>
        trx
          .selectFrom('app.payout')
          .selectAll()
          .where('purpose', '=', 'salary')
          .executeTakeFirstOrThrow(),
      );
      await expect(
        sys((trx) =>
          trx
            .insertInto('app.payout')
            .values({ ...p, id: undefined } as never)
            .execute(),
        ),
      ).rejects.toThrow(/payout_payslip_idx|duplicate/);
    }, 120_000);

    it('staff see their own final payslip and its PDF, and nobody else’s', async () => {
      const mine = await meera.get('/v1/payroll/me').expect(200);
      expect(mine.body.payslips).toHaveLength(1);
      const id = mine.body.payslips[0].id as string;
      const slip = await meera.get(`/v1/payroll/payslips/${id}`).expect(200);
      expect(slip.body.payout.status).toBe('paid');
      expect(slip.body.days.lop).toBe(2.5);
      const pdf = await meera
        .get(`/v1/payroll/payslips/${id}/pdf`)
        .buffer(true)
        .parse((res, cb) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => cb(null, Buffer.concat(chunks)));
        });
      expect(pdf.status).toBe(200);
      expect(pdf.headers['content-type']).toBe('application/pdf');
      expect((pdf.body as Buffer).subarray(0, 5).toString('latin1')).toBe('%PDF-');
      const other = await sys<{ id: string }>((trx) =>
        trx
          .selectFrom('app.payslip')
          .select('id')
          .where('run_id', '=', ids.run!)
          .where('staff_id', '<>', ids.meera!)
          .executeTakeFirstOrThrow(),
      );
      await meera.get(`/v1/payroll/payslips/${other.id}`).expect(404);
      await meera.get(`/v1/payroll/staff/${ids.sunil}`).expect(403);
    });
  });

  describe('documents and appraisals', () => {
    it('lists contracts that expire within 60 days', async () => {
      const pdf = Buffer.from('%PDF-1.4\n%%EOF\n');
      await owner
        .upload(
          `/v1/staff/${ids.sunil}/documents?category=contract&title=Contract&expiresOn=${addDays(today, 30)}`,
          pdf,
          'application/pdf',
          'contract.pdf',
        )
        .expect(201);
      await owner
        .upload(
          `/v1/staff/${ids.priya}/documents?category=contract&expiresOn=${addDays(today, 300)}`,
          pdf,
          'application/pdf',
          'contract.pdf',
        )
        .expect(201);
      const r = await owner.get('/v1/hr/contracts/expiring').expect(200);
      expect(r.body.contracts.map((c: { staffId: string }) => c.staffId)).toEqual([ids.sunil]);
    });

    it('appraisals go draft, shared, acknowledged', async () => {
      const a = await priya.post(`/v1/hr/staff/${ids.meera}/appraisals`, {
        period: '2026',
        strengths: 'Clear teaching',
      });
      // The principal has no hr.manage; the owner writes it.
      expect(a.status).toBe(403);
      const made = await owner
        .post(`/v1/hr/staff/${ids.meera}/appraisals`, {
          period: '2026',
          strengths: 'Clear teaching',
        })
        .expect(201);
      expect((await meera.get('/v1/hr/me').expect(200)).body.appraisals).toHaveLength(0);
      expect(
        (await owner.post(`/v1/hr/appraisals/${made.body.id}/share`).expect(400)).body.error.code,
      ).toBe('rating_required');
      await owner
        .put(`/v1/hr/appraisals/${made.body.id}`, {
          period: '2026',
          rating: 4,
          strengths: 'Clear teaching',
        })
        .expect(200);
      await owner.post(`/v1/hr/appraisals/${made.body.id}/share`).expect(200);
      await owner
        .put(`/v1/hr/appraisals/${made.body.id}`, { period: '2026', rating: 5 })
        .expect(409);
      expect((await meera.get('/v1/hr/me').expect(200)).body.appraisals).toHaveLength(1);
      const ack = await meera
        .post(`/v1/hr/appraisals/${made.body.id}/acknowledge`, { comment: 'Thank you' })
        .expect(200);
      expect(ack.body).toMatchObject({ status: 'acknowledged', staffComment: 'Thank you' });
      await priya.post(`/v1/hr/appraisals/${made.body.id}/acknowledge`, {}).expect(404);
    });
  });
});

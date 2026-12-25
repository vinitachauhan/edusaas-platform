import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { scanCode } from '../../../apps/api/src/attendance/scan-code';
import { CreditsService } from '../../../apps/api/src/comms/credits.service';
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
const todayIn = (tz: string) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
const addDays = (d: string, n: number) =>
  new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const weekdayOf = (d: string) => new Date(`${d}T00:00:00Z`).getUTCDay() || 7;
const MP4 = Buffer.concat([
  Buffer.from([0, 0, 0, 0x18]),
  Buffer.from('ftypisom', 'latin1'),
  Buffer.alloc(4096, 7),
]);

/**
 * Phase 6 (ADR 0008): timetables with clash detection, substitutions, daily and
 * period registers, offline sync without duplicates, the lock and approved changes,
 * ID-card scanning, recordings and absence alerts.
 */
describe('Phase 6: timetable and attendance', () => {
  let world: World;
  let school: SchoolFixture;
  let other: SchoolFixture;
  let owner: Client;
  let ownerOther: Client;
  let meera: Client; // subject teacher, 8A maths
  let ravi: Client; // class teacher, 8A
  let sunil: Client; // subject teacher, 8B maths
  let parent: Client;
  const today = todayIn(TZ);
  const weekday = weekdayOf(today);
  const yesterday = addDays(today, -1);
  const ids: Record<string, string> = {};
  const PARENT_PHONE = '+919800000061';

  const smsTo = (to: string) => world.regions.in.messages.sent.filter((m) => m.to === to);
  const settle = () => world.regions.in.notifications.idle();

  async function member(email: string, staffId: string, roleId: string, scope: object) {
    await owner
      .post(`/v1/staff/${staffId}/invite`, { roleId, scope, identifier: email })
      .expect(201);
    return api(
      world,
      'in',
      await regionSession(world, await otpLogin(world, email), 'in'),
      school.tenantId,
    );
  }

  beforeAll(async () => {
    world = await startWorld();
    school = await seedSchool(world.regions.in, 'p6school', 'owner@p6school.test');
    other = await seedSchool(world.regions.in, 'p6other', 'owner@p6other.test');
    owner = api(
      world,
      'in',
      (await mfaSession(world, school.ownerEmail, 'in')).token,
      school.tenantId,
    );
    ownerOther = api(
      world,
      'in',
      (await mfaSession(world, other.ownerEmail, 'in')).token,
      other.tenantId,
    );
    // Every day works, so the suite runs on any day of the week.
    await world.regions.in.asSystem(school.tenantId, (trx) =>
      trx
        .updateTable('app.branch')
        .set({ working_days: [1, 2, 3, 4, 5, 6, 7] })
        .execute(),
    );
    // Since Phase 9 (ADR 0011 sections 4 and 5), an Indian SMS needs the organisation's DLT
    // template for its kind and a credit per segment.
    await world.regions.in.asSystem(school.tenantId, async (trx) => {
      await trx
        .insertInto('app.comms_setting')
        .values({
          tenant_id: school.tenantId,
          dlt_entity_id: '1201159100000000006',
          sms_templates: JSON.stringify({
            attendance_alert: '1207161000000000006',
            attendance_corrected: '1207161000000000007',
          }),
        })
        .execute();
      await world.regions.in.app
        .get(CreditsService)
        .add(trx, school.tenantId, { channel: 'sms', amount: 100, reason: 'grant', ref: 'p6-sms' });
    });
    await owner
      .post('/v1/academic-years', {
        name: 'This year',
        startsOn: addDays(today, -200),
        endsOn: addDays(today, 200),
        isCurrent: true,
      })
      .expect(201);
    // Locks far enough away that "today" stays open whatever time the suite runs.
    await owner
      .patch('/v1/attendance/settings', {
        dailyLockTime: '23:59',
        periodLockMinutes: 10080,
        alertChannels: ['in_app', 'sms', 'email'],
      })
      .expect(200);
    const bells = await owner
      .post('/v1/bell-schedules', {
        branchId: school.mainBranch,
        name: 'Every day',
        days: [1, 2, 3, 4, 5, 6, 7],
      })
      .expect(201);
    await owner
      .put(`/v1/bell-schedules/${bells.body.id}/periods`, {
        periods: [
          { name: 'Period 1', startsAt: '08:00', endsAt: '08:45' },
          { name: 'Period 2', startsAt: '08:45', endsAt: '09:30' },
          { name: 'Break', kind: 'break', startsAt: '09:30', endsAt: '09:45' },
        ],
      })
      .expect(200);
    const sched = await owner.get(`/v1/bell-schedules?branchId=${school.mainBranch}`).expect(200);
    const periods = sched.body[0].periods as { id: string; name: string }[];
    ids.p1 = periods.find((p) => p.name === 'Period 1')!.id;
    ids.p2 = periods.find((p) => p.name === 'Period 2')!.id;
    ids.brk = periods.find((p) => p.name === 'Break')!.id;
    ids.room = (
      await owner.post('/v1/rooms', { branchId: school.mainBranch, name: 'Room 1' }).expect(201)
    ).body.id;

    const staff = async (fullName: string, email: string) =>
      (
        await owner
          .post('/v1/staff', {
            fullName,
            email,
            branchId: school.mainBranch,
            subjectIds: [school.maths],
          })
          .expect(201)
      ).body.id as string;
    ids.meera = await staff('Meera Iyer', 'meera@p6school.test');
    ids.ravi = await staff('Ravi Kumar', 'ravi@p6school.test');
    ids.sunil = await staff('Sunil Das', 'sunil@p6school.test');
    meera = await member('meera@p6school.test', ids.meera, school.roleIds.subject_teacher!, {
      type: 'subject_in_group',
      groupId: school.section8A,
      subjectId: school.maths,
    });
    ravi = await member('ravi@p6school.test', ids.ravi, school.roleIds.class_teacher!, {
      type: 'group',
      groupId: school.section8A,
    });
    sunil = await member('sunil@p6school.test', ids.sunil, school.roleIds.subject_teacher!, {
      type: 'subject_in_group',
      groupId: school.section8B,
      subjectId: school.maths,
    });

    // The child's mother, with a phone, an email and the app.
    await owner
      .post(`/v1/students/${school.child}/guardians`, {
        guardian: { fullName: 'Asha Rao', phone: PARENT_PHONE, email: 'asha@p6school.test' },
        relationship: 'mother',
      })
      .expect(201);
    const s = await owner.get(`/v1/students/${school.child}`).expect(200);
    ids.guardian = s.body.guardians[0].id;
    await owner
      .post(`/v1/guardians/${ids.guardian}/invite`, { identifier: 'asha@p6school.test' })
      .expect(201);
    parent = api(
      world,
      'in',
      await regionSession(world, await otpLogin(world, 'asha@p6school.test'), 'in'),
      school.tenantId,
    );
  });
  afterAll(async () => world?.close());

  describe('timetable', () => {
    it('places lessons and refuses teacher, room and group clashes with the clashing slot', async () => {
      const a = await owner
        .post('/v1/timetable/slots', {
          groupId: school.section8A,
          weekday,
          periodId: ids.p1,
          subjectId: school.maths,
          staffId: ids.meera,
          roomId: ids.room,
        })
        .expect(201);
      expect(a.body).toMatchObject({
        periodName: 'Period 1',
        startsAt: '08:00',
        staffName: 'Meera Iyer',
      });
      ids.slot8A = a.body.id;

      const teacher = await owner
        .post('/v1/timetable/slots', {
          groupId: school.section8B,
          weekday,
          periodId: ids.p1,
          subjectId: school.maths,
          staffId: ids.meera,
        })
        .expect(409);
      expect(teacher.body.error.code).toBe('clash');
      expect(teacher.body.error.details.clashes[0]).toMatchObject({
        reasons: ['teacher'],
        slot: { id: ids.slot8A },
      });
      const room = await owner
        .post('/v1/timetable/slots', {
          groupId: school.section8B,
          weekday,
          periodId: ids.p1,
          subjectId: school.maths,
          staffId: ids.ravi,
          roomId: ids.room,
        })
        .expect(409);
      expect(room.body.error.details.clashes[0].reasons).toEqual(['room']);
      // A Class 8 lesson clashes with its section 8A at the same time.
      const group = await owner
        .post('/v1/timetable/slots', {
          groupId: school.class8,
          weekday,
          periodId: ids.p1,
          subjectId: school.maths,
        })
        .expect(409);
      expect(group.body.error.details.clashes[0].reasons).toEqual(['group']);
      // Breaks are not lessons.
      const br = await owner
        .post('/v1/timetable/slots', {
          groupId: school.section8B,
          weekday,
          periodId: ids.brk,
          subjectId: school.maths,
        })
        .expect(400);
      expect(br.body.error.code).toBe('not_a_teaching_period');

      ids.slot8B = (
        await owner
          .post('/v1/timetable/slots', {
            groupId: school.section8B,
            weekday,
            periodId: ids.p2,
            subjectId: school.maths,
            staffId: ids.ravi,
          })
          .expect(201)
      ).body.id;
      ids.slot8Ap2 = (
        await owner
          .post('/v1/timetable/slots', {
            groupId: school.section8A,
            weekday,
            periodId: ids.p2,
            subjectId: school.maths,
            staffId: ids.meera,
          })
          .expect(201)
      ).body.id;
      // Moving Ravi's lesson onto Meera's P1 room clashes too.
      await owner
        .patch(`/v1/timetable/slots/${ids.slot8B}`, { periodId: ids.p1, roomId: ids.room })
        .expect(409);
      expect((await owner.get('/v1/timetable/clashes').expect(200)).body.clashes).toEqual([]);
    });

    it('shows class, teacher and my timetables; periods in use cannot be removed', async () => {
      const cls = await owner.get(`/v1/timetable?groupId=${school.section8A}`).expect(200);
      expect(cls.body.slots.map((s: { id: string }) => s.id).sort()).toEqual(
        [ids.slot8A, ids.slot8Ap2].sort(),
      );
      const mine = await meera.get('/v1/timetable?mine=1').expect(200);
      expect(mine.body.staffId).toBe(ids.meera);
      expect(mine.body.slots).toHaveLength(2);
      // The parent sees their child's class timetable.
      const kid = await parent.get('/v1/timetable?mine=1').expect(200);
      expect(kid.body.slots.map((s: { groupId: string }) => s.groupId)).toContain(school.section8A);
      // A teacher cannot build the timetable.
      await meera
        .post('/v1/timetable/slots', {
          groupId: school.section8A,
          weekday: (weekday % 7) + 1,
          periodId: ids.p1,
          subjectId: school.maths,
        })
        .expect(403);
      const sched = await owner.get(`/v1/bell-schedules?branchId=${school.mainBranch}`).expect(200);
      const r = await owner
        .put(`/v1/bell-schedules/${sched.body[0].id}/periods`, {
          periods: [{ name: 'Period 1', startsAt: '08:00', endsAt: '08:45' }],
        })
        .expect(409);
      expect(r.body.error.code).toBe('period_in_use');
    });
  });

  describe('substitutions', () => {
    it('suggests free teachers, refuses busy ones and lets the substitute mark the period', async () => {
      const needs = await owner
        .get(`/v1/substitutions/needs?staffId=${ids.meera}&date=${today}`)
        .expect(200);
      expect(needs.body.lessons).toHaveLength(2);
      const sug = await owner
        .get(`/v1/substitutions/suggest?slotId=${ids.slot8A}&date=${today}`)
        .expect(200);
      const names = sug.body.suggestions.map((s: { name: string }) => s.name);
      expect(names).toEqual(expect.arrayContaining(['Ravi Kumar', 'Sunil Das']));
      expect(names).not.toContain('Meera Iyer');
      // Ravi teaches 8B in Period 2, so he cannot cover 8A's Period 2.
      const busy = await owner
        .post('/v1/substitutions', {
          slotId: ids.slot8Ap2,
          date: today,
          substituteStaffId: ids.ravi,
        })
        .expect(409);
      expect(busy.body.error.code).toBe('substitute_busy');

      // Sunil's scope is 8B: 8A's register is closed to him until he covers it.
      const key = { kind: 'period', slotId: ids.slot8A, date: today };
      await sunil
        .get(`/v1/attendance/register?kind=period&slotId=${ids.slot8A}&date=${today}`)
        .expect(403);
      const sub = await owner
        .post('/v1/substitutions', {
          slotId: ids.slot8A,
          date: today,
          substituteStaffId: ids.sunil,
          reason: 'Meera on leave',
        })
        .expect(201);
      const reg = await sunil
        .get(`/v1/attendance/register?kind=period&slotId=${ids.slot8A}&date=${today}`)
        .expect(200);
      expect(reg.body).toMatchObject({ canMark: true, teacherStaffId: ids.sunil });
      const saved = await sunil
        .put('/v1/attendance/sessions', {
          ...key,
          baseVersion: 0,
          records: [
            { studentId: school.child, status: 'present' },
            { studentId: school.classmate, status: 'present' },
          ],
        })
        .expect(200);
      expect(saved.body).toMatchObject({ status: 'saved', applied: 2, version: 1 });
      ids.periodSession = saved.body.sessionId;
      const today8 = await sunil.get(`/v1/attendance/today?date=${today}`).expect(200);
      expect(today8.body.periods[0]).toMatchObject({ covering: true, slot: { id: ids.slot8A } });
      // Cancelled lessons have no register.
      await owner.delete(`/v1/substitutions/${sub.body.id}`).expect(204);
      await sunil
        .get(`/v1/attendance/register?kind=period&slotId=${ids.slot8A}&date=${today}`)
        .expect(403);
      await owner
        .post('/v1/substitutions', { slotId: ids.slot8Ap2, date: today, cancelled: true })
        .expect(201);
      const c = await meera
        .get(`/v1/attendance/register?kind=period&slotId=${ids.slot8Ap2}&date=${today}`)
        .expect(409);
      expect(c.body.error.code).toBe('lesson_cancelled');
    });
  });

  describe('daily register, alerts and offline sync', () => {
    it('saves a register, alerts the parent once, and corrects once', async () => {
      const reg = await ravi
        .get(`/v1/attendance/register?kind=daily&groupId=${school.section8A}&date=${today}`)
        .expect(200);
      expect(reg.body).toMatchObject({ version: 0, locked: false, canMark: true, working: true });
      expect(reg.body.students).toHaveLength(2);
      const before = smsTo(PARENT_PHONE).length;
      const key = { kind: 'daily', groupId: school.section8A, date: today };
      const r1 = await ravi
        .put('/v1/attendance/sessions', {
          ...key,
          baseVersion: 0,
          records: [
            { studentId: school.child, status: 'absent', note: 'Fever, mother called' },
            { studentId: school.classmate, status: 'present' },
          ],
        })
        .expect(200);
      expect(r1.body).toMatchObject({ status: 'saved', version: 1, applied: 2, conflicts: [] });
      ids.daily = r1.body.sessionId;
      await settle();
      const sms = smsTo(PARENT_PHONE).slice(before);
      expect(sms).toHaveLength(1);
      expect(sms[0]).toMatchObject({ channel: 'sms', template: 'attendance_alert' });
      // First name only, never the teacher's note.
      expect(sms[0]!.params).toMatchObject({ student: 'Aarav', status: 'absent', date: today });
      expect(JSON.stringify(sms[0]!.params)).not.toContain('Fever');
      expect(world.regions.in.messages.lastTo('asha@p6school.test')?.template).toBe(
        'attendance_alert',
      );

      // Saving the same register again sends nothing.
      const r2 = await ravi
        .put('/v1/attendance/sessions', {
          ...key,
          baseVersion: 1,
          records: [{ studentId: school.child, status: 'absent' }],
        })
        .expect(200);
      expect(r2.body.status).toBe('unchanged');
      // Marked absent by mistake: one correction; back to absent: no second alert.
      await ravi
        .put('/v1/attendance/sessions', {
          ...key,
          baseVersion: 1,
          records: [{ studentId: school.child, status: 'present' }],
        })
        .expect(200);
      await settle();
      const fix = smsTo(PARENT_PHONE).slice(before);
      expect(fix.map((m) => m.template)).toEqual(['attendance_alert', 'attendance_corrected']);
      await ravi
        .put('/v1/attendance/sessions', {
          ...key,
          baseVersion: 2,
          records: [{ studentId: school.child, status: 'absent' }],
        })
        .expect(200);
      await settle();
      expect(smsTo(PARENT_PHONE).slice(before)).toHaveLength(2);

      // In the app, too.
      const inbox = await parent.get('/v1/notifications/mine').expect(200);
      expect(inbox.body.unread).toBeGreaterThanOrEqual(1);
      await parent.post(`/v1/notifications/${inbox.body.notifications[0].id}/read`).expect(204);
      await ravi.post(`/v1/notifications/${inbox.body.notifications[0].id}/read`).expect(404);
    });

    it('replays an offline operation once, however many times it arrives', async () => {
      const opId = crypto.randomUUID();
      const body = {
        kind: 'daily',
        groupId: school.section8A,
        date: today,
        opId,
        offline: true,
        baseVersion: 3,
        records: [{ studentId: school.classmate, status: 'late' }],
      };
      const [a, b, c] = await Promise.all([
        ravi.put('/v1/attendance/sessions', body),
        ravi.put('/v1/attendance/sessions', body),
        ravi.put('/v1/attendance/sessions', body),
      ]);
      for (const r of [a, b, c]) expect(r.status).toBe(200);
      const versions = new Set([a, b, c].map((r) => r.body.version));
      expect(versions.size).toBe(1);
      expect([a, b, c].filter((r) => r.body.replayed)).toHaveLength(2);
      const again = await ravi.put('/v1/attendance/sessions', body).expect(200);
      expect(again.body).toMatchObject({ replayed: true, version: a.body.version });
      const rows = await world.regions.in.asSystem(school.tenantId, (trx) =>
        trx
          .selectFrom('app.attendance_record')
          .select(['student_id', 'status', 'source'])
          .where('session_id', '=', ids.daily!)
          .execute(),
      );
      expect(rows).toHaveLength(2);
      expect(rows.find((r) => r.student_id === school.classmate)).toMatchObject({
        status: 'late',
        source: 'offline',
      });
      // Someone else's operation id is not replayed for you.
      const taken = await owner.put('/v1/attendance/sessions', body).expect(409);
      expect(taken.body.error.code).toBe('operation_conflict');
    });

    it('keeps newer server marks and reports them as conflicts', async () => {
      const reg = await ravi
        .get(`/v1/attendance/register?kind=daily&groupId=${school.section8A}&date=${today}`)
        .expect(200);
      const base = reg.body.version as number;
      // Online: the owner marks the classmate present.
      await owner
        .put('/v1/attendance/sessions', {
          kind: 'daily',
          groupId: school.section8A,
          date: today,
          baseVersion: base,
          records: [{ studentId: school.classmate, status: 'present' }],
        })
        .expect(200);
      // A device that last saw `base` syncs "absent" for both.
      const r = await ravi
        .put('/v1/attendance/sessions', {
          kind: 'daily',
          groupId: school.section8A,
          date: today,
          opId: crypto.randomUUID(),
          offline: true,
          baseVersion: base,
          records: [
            { studentId: school.classmate, status: 'absent' },
            { studentId: school.child, status: 'absent' },
          ],
        })
        .expect(200);
      expect(r.body.conflicts).toEqual([
        { studentId: school.classmate, kept: 'present', yours: 'absent' },
      ]);
      const after = await ravi
        .get(`/v1/attendance/register?kind=daily&groupId=${school.section8A}&date=${today}`)
        .expect(200);
      expect(
        after.body.students.find((s: { id: string }) => s.id === school.classmate).status,
      ).toBe('present');
    });

    it('refuses future dates, non-working days and students outside the register', async () => {
      const f = await ravi
        .put('/v1/attendance/sessions', {
          kind: 'daily',
          groupId: school.section8A,
          date: addDays(today, 1),
          records: [{ studentId: school.child, status: 'present' }],
        })
        .expect(400);
      expect(f.body.error.code).toBe('future_date');
      const holiday = addDays(today, -3);
      await owner
        .post('/v1/holidays', { name: 'Festival', startsOn: holiday, endsOn: holiday })
        .expect(201);
      const h = await ravi
        .put('/v1/attendance/sessions', {
          kind: 'daily',
          groupId: school.section8A,
          date: holiday,
          records: [{ studentId: school.child, status: 'present' }],
        })
        .expect(400);
      expect(h.body.error.code).toBe('not_a_working_day');
      const o = await owner
        .put('/v1/attendance/sessions', {
          kind: 'daily',
          groupId: school.section8A,
          date: today,
          records: [{ studentId: school.northStudent, status: 'present' }],
        })
        .expect(400);
      expect(o.body.error.code).toBe('not_in_register');
      // Out of scope: Ravi's class is 8A.
      await ravi
        .put('/v1/attendance/sessions', {
          kind: 'daily',
          groupId: school.section8B,
          date: today,
          records: [{ studentId: school.child, status: 'present' }],
        })
        .expect(403);
    });

    it('saves a 40-student register in under a second at p95', async () => {
      const big = await world.regions.in.asSystem(school.tenantId, async (trx) => {
        const g = await trx
          .insertInto('app.academic_group')
          .values({
            tenant_id: school.tenantId,
            branch_id: school.mainBranch,
            parent_id: school.class8,
            kind: 'section',
            name: '8C',
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        const students = await trx
          .insertInto('app.student')
          .values(
            Array.from({ length: 40 }, (_, i) => ({
              tenant_id: school.tenantId,
              branch_id: school.mainBranch,
              group_id: g.id,
              full_name: `Student ${i + 1}`,
              roll_no: String(i + 1).padStart(2, '0'),
            })),
          )
          .returning('id')
          .execute();
        return { group: g.id, students: students.map((s) => s.id) };
      });
      const times: number[] = [];
      let version = 0;
      for (let run = 0; run < 30; run++) {
        const started = performance.now();
        const r = await owner
          .put('/v1/attendance/sessions', {
            kind: 'daily',
            groupId: big.group,
            date: today,
            baseVersion: version,
            records: big.students.map((id, i) => ({
              studentId: id,
              status: (i + run) % 7 === 0 ? 'absent' : 'present',
            })),
          })
          .expect(200);
        times.push(performance.now() - started);
        version = r.body.version;
      }
      times.sort((a, b) => a - b);
      const p95 = times[Math.ceil(times.length * 0.95) - 1]!;
      expect(p95).toBeLessThan(1000);
    });
  });

  describe('the lock', () => {
    it('turns a teacher’s change after the lock into a request; approving applies and audits it', async () => {
      // Meera's period two weeks ago: locked (7 days after it ended).
      const past = addDays(today, -14);
      const key = { kind: 'period', slotId: ids.slot8A, date: past };
      const reg = await meera
        .get(`/v1/attendance/register?kind=period&slotId=${ids.slot8A}&date=${past}`)
        .expect(200);
      expect(reg.body).toMatchObject({ locked: true, canEditAfterLock: false });
      const noReason = await meera
        .put('/v1/attendance/sessions', {
          ...key,
          records: [{ studentId: school.child, status: 'absent' }],
        })
        .expect(400);
      expect(noReason.body.error.code).toBe('reason_required');
      const req = await meera
        .put('/v1/attendance/sessions', {
          ...key,
          reason: 'Forgot to mark that day',
          records: [{ studentId: school.child, status: 'absent' }],
        })
        .expect(200);
      expect(req.body).toMatchObject({ status: 'change_requested', applied: 0 });
      // Synced from a device after the lock: a request too, with a default reason.
      const offline = await meera
        .put('/v1/attendance/sessions', {
          ...key,
          opId: crypto.randomUUID(),
          offline: true,
          baseVersion: null,
          records: [{ studentId: school.classmate, status: 'present' }],
        })
        .expect(200);
      expect(offline.body.status).toBe('change_requested');

      // Ravi (class teacher of 8A) decides.
      const list = await ravi.get('/v1/attendance/changes').expect(200);
      const mine = list.body.changes.find((c: { id: string }) => c.id === req.body.changeId);
      expect(mine).toMatchObject({ canDecide: true, items: [{ to: 'absent', from: null }] });
      await meera.post(`/v1/attendance/changes/${req.body.changeId}/approve`).expect(403);
      await ravi
        .post(`/v1/attendance/changes/${req.body.changeId}/approve`, { note: 'OK' })
        .expect(201);
      await ravi.post(`/v1/attendance/changes/${req.body.changeId}/approve`).expect(409);
      await ravi
        .post(`/v1/attendance/changes/${offline.body.changeId}/reject`, { note: 'Wrong day' })
        .expect(201);
      const after = await meera
        .get(`/v1/attendance/register?kind=period&slotId=${ids.slot8A}&date=${past}`)
        .expect(200);
      const marks = Object.fromEntries(
        after.body.students.map((s: { id: string; status: string | null }) => [s.id, s.status]),
      );
      expect(marks).toEqual({ [school.child]: 'absent', [school.classmate]: null });

      const audit = await world.regions.in.asSystem(school.tenantId, (trx) =>
        trx
          .selectFrom('app.audit_log')
          .select(['metadata', 'actor_user_id'])
          .where('action', '=', 'attendance.changed_after_lock')
          .execute(),
      );
      const entry = audit.find(
        (e) => (e.metadata as { changeId?: string }).changeId === req.body.changeId,
      );
      expect(entry?.metadata).toMatchObject({
        reason: 'Forgot to mark that day',
        changes: [{ studentId: school.child, old: null, new: 'absent' }],
      });
    });

    it('lets an approver edit a locked register directly, audited with old and new values', async () => {
      const key = { kind: 'daily', groupId: school.section8A, date: yesterday };
      // Yesterday's register locked at 23:59 yesterday.
      const r = await ravi
        .put('/v1/attendance/sessions', {
          ...key,
          reason: 'Entered late',
          records: [{ studentId: school.child, status: 'excused' }],
        })
        .expect(200);
      expect(r.body).toMatchObject({ status: 'saved', locked: true, applied: 1 });
      const changes = await ravi.get('/v1/attendance/changes?status=approved').expect(200);
      expect(changes.body.changes.map((c: { id: string }) => c.id)).toContain(r.body.changeId);
      const rec = await world.regions.in.asSystem(school.tenantId, (trx) =>
        trx
          .selectFrom('app.attendance_record')
          .select(['status', 'source'])
          .where('session_id', '=', r.body.sessionId)
          .executeTakeFirstOrThrow(),
      );
      expect(rec).toEqual({ status: 'excused', source: 'approved_change' });
    });
  });

  describe('ID-card scan', () => {
    it('marks the card holder present; foreign cards and other classes are refused', async () => {
      const secret = await world.regions.in.asSystem(school.tenantId, async (trx) => {
        await trx
          .updateTable('app.student')
          .set({ admission_no: 'ADM-0061' })
          .where('id', '=', school.classmate)
          .execute();
        return (
          await trx
            .selectFrom('app.tenant')
            .select('scan_secret')
            .where('tenant_id', '=', school.tenantId)
            .executeTakeFirstOrThrow()
        ).scan_secret;
      });
      const otherSecret = await world.regions.in.asSystem(
        other.tenantId,
        async (trx) =>
          (
            await trx
              .selectFrom('app.tenant')
              .select('scan_secret')
              .where('tenant_id', '=', other.tenantId)
              .executeTakeFirstOrThrow()
          ).scan_secret,
      );
      expect(Buffer.compare(secret, otherSecret)).not.toBe(0);
      const key = { kind: 'daily', groupId: school.section8A, date: today };
      const s = await ravi
        .post('/v1/attendance/scan', { ...key, code: scanCode(secret, school.child) })
        .expect(201);
      expect(s.body).toMatchObject({ student: { id: school.child }, status: 'present' });
      const typed = await ravi
        .post('/v1/attendance/scan', { ...key, code: 'adm-0061' })
        .expect(201);
      expect(typed.body.student.id).toBe(school.classmate);
      // A card from another organisation, or a forged one.
      const foreign = await ravi
        .post('/v1/attendance/scan', { ...key, code: scanCode(otherSecret, school.child) })
        .expect(400);
      expect(foreign.body.error.code).toBe('invalid_code');
      // A student of another class.
      const north = await ravi
        .post('/v1/attendance/scan', { ...key, code: scanCode(secret, school.northStudent) })
        .expect(400);
      expect(north.body.error.code).toBe('not_in_register');
    });
  });

  describe('recordings', () => {
    it('flags a recording as pending, then takes an upload checked by its bytes', async () => {
      const sid = ids.periodSession!;
      const p = await meera
        .patch(`/v1/attendance/sessions/${sid}`, { recordingPending: true })
        .expect(200);
      expect(p.body.recordingStatus).toBe('pending');
      const bad = await meera
        .upload(
          `/v1/attendance/sessions/${sid}/recording/upload`,
          Buffer.from('not a video at all, just text'),
          'video/mp4',
          'x.mp4',
        )
        .expect(400);
      expect(bad.body.error.code).toBe('unsupported_type');
      await meera
        .post(`/v1/attendance/sessions/${sid}/recording/link`, { url: 'http://example.com/v' })
        .expect(400);
      const up = await meera
        .upload(`/v1/attendance/sessions/${sid}/recording/upload`, MP4, 'video/mp4', 'algebra.mp4')
        .expect(201);
      expect(up.body).toMatchObject({ contentType: 'video/mp4', sizeBytes: MP4.length });
      const got = await parent.get(`/v1/attendance/sessions/${sid}/recording`).expect(200);
      expect(got.body).toMatchObject({ recordingStatus: 'ready', recording: { kind: 'upload' } });
      const u = new URL(got.body.recording.url);
      const file = await request(world.regions.in.url)
        .get(`${u.pathname}${u.search}`)
        .buffer(true)
        .parse((r, cb) => {
          const chunks: Buffer[] = [];
          r.on('data', (c: Buffer) => chunks.push(c));
          r.on('end', () => cb(null, Buffer.concat(chunks)));
        })
        .expect(200);
      expect(Buffer.compare(file.body as Buffer, MP4)).toBe(0);
      // A link replaces the upload.
      await meera
        .post(`/v1/attendance/sessions/${sid}/recording/link`, {
          url: 'https://videos.example.com/algebra',
        })
        .expect(201);
      const link = await meera.get(`/v1/attendance/sessions/${sid}/recording`).expect(200);
      expect(link.body.recording).toMatchObject({
        kind: 'link',
        url: 'https://videos.example.com/algebra',
      });
      // Sunil taught this lesson (as substitute), so he may attach; a parent may only watch.
      await parent
        .post(`/v1/attendance/sessions/${sid}/recording/link`, { url: 'https://x.example.com' })
        .expect(403);
      await meera.delete(`/v1/attendance/sessions/${sid}/recording`).expect(204);
      // Daily registers have no recordings.
      await owner
        .patch(`/v1/attendance/sessions/${ids.daily}`, { recordingPending: true })
        .expect(400);
    });
  });

  describe('reports', () => {
    it('gives a month grid, a student summary and the parent’s view of their child only', async () => {
      const month = today.slice(0, 7);
      const grid = await ravi
        .get(`/v1/attendance/month?groupId=${school.section8A}&month=${month}`)
        .expect(200);
      expect(grid.body.dates).toContain(today);
      const kid = grid.body.students.find((s: { id: string }) => s.id === school.child);
      expect(kid.marks[today]).toBeDefined();
      const st = await owner.get(`/v1/students/${school.child}/attendance`).expect(200);
      expect(st.body.summary.total).toBeGreaterThanOrEqual(1);
      expect(st.body.bySubject[0].subjectName).toBe('Mathematics');
      const mine = await parent.get('/v1/attendance/mine').expect(200);
      expect(mine.body.children.map((c: { student: { id: string } }) => c.student.id)).toEqual([
        school.child,
      ]);
      expect(mine.body.children[0].days[0]).not.toHaveProperty('note');
      await parent.get(`/v1/students/${school.classmate}/attendance`).expect(403);
      await parent
        .get(`/v1/attendance/register?kind=daily&groupId=${school.section8A}&date=${today}`)
        .expect(403);
      await parent
        .put('/v1/attendance/sessions', {
          kind: 'daily',
          groupId: school.section8A,
          date: today,
          records: [{ studentId: school.child, status: 'present' }],
        })
        .expect(403);
    });
  });

  describe('isolation', () => {
    it('keeps registers, timetables and recordings inside their tenant', async () => {
      await ownerOther.get(`/v1/attendance/sessions/${ids.periodSession}/recording`).expect(404);
      await ownerOther.patch(`/v1/timetable/slots/${ids.slot8A}`, { weekday: 1 }).expect(404);
      await ownerOther.post(`/v1/attendance/changes/${crypto.randomUUID()}/approve`).expect(404);
      const r = await ownerOther
        .get(`/v1/attendance/register?kind=daily&groupId=${school.section8A}&date=${today}`)
        .expect(404);
      expect(r.body.error.code).toBe('not_found');
      // Another tenant's id in a save is just unknown.
      await ownerOther
        .put('/v1/attendance/sessions', {
          kind: 'daily',
          groupId: other.section8A,
          date: today,
          records: [{ studentId: school.child, status: 'present' }],
        })
        .expect((res) => expect([400, 404]).toContain(res.status));
      // The owner of one school cannot pass another tenant's header.
      await owner.as(other.tenantId).get('/v1/timetable?mine=1').expect(404);
    });
  });
});

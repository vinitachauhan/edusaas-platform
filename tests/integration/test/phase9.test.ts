import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CommsClockService } from '../../../apps/api/src/comms/comms-clock.service';
import { CreditsService } from '../../../apps/api/src/comms/credits.service';
import { SubscriptionsService } from '../../../apps/control-plane/src/billing/subscriptions.service';
import type { TenantTrx } from '../../../apps/api/src/tenancy/tenant-db.service';
import {
  api,
  createStaff,
  mfaSession,
  otpLogin,
  regionSession,
  type SchoolFixture,
  seedSchool,
  staffLogin,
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
/** A 1x1 PNG. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

/**
 * Phase 9 (ADR 0011): notices and class posts, teacher-parent chat with office hours and
 * moderation, paid channels with credits that stop at zero, the calendar and PTMs,
 * homework, the library, service tasks, the visitor log, dashboards and reports.
 */
describe('Phase 9: communication, LMS, operations and reports', () => {
  let world: World;
  let school: SchoolFixture;
  let owner: Client;
  let teacher: Client;
  let parent: Client;
  let student: Client;
  let worker: Client;
  const today = todayIn(TZ);
  const m = {} as Record<'teacher' | 'parent' | 'worker' | 'owner', string>;
  let guardianId = '';

  const region = () => world.regions.in;
  const db = <T>(fn: (trx: TenantTrx) => Promise<T>) => region().asSystem(school.tenantId, fn);
  const flush = async () => {
    await region().notifications.idle();
    await region().notifications.flush(school.tenantId);
  };
  const internalCredits = (body: object) =>
    request(region().url)
      .post(`/internal/v1/platform/tenants/${school.tenantId}/credits`)
      .set('x-internal-token', world.apiEnv.in.CONTROL_PLANE_SERVICE_TOKEN)
      .send(body);
  const login = async (email: string) =>
    api(
      world,
      'in',
      await regionSession(world, await otpLogin(world, email), 'in'),
      school.tenantId,
    );
  const membershipOfStaff = async (staffId: string) =>
    (
      await db((trx) =>
        trx
          .selectFrom('app.staff')
          .select('membership_id')
          .where('id', '=', staffId)
          .executeTakeFirstOrThrow(),
      )
    ).membership_id!;

  async function staffMember(name: string, email: string, roleKey: string, scope: object) {
    const id = (
      await owner
        .post('/v1/staff', { fullName: name, email, branchId: school.mainBranch, subjectIds: [] })
        .expect(201)
    ).body.id as string;
    await owner
      .post(`/v1/staff/${id}/invite`, { roleId: school.roleIds[roleKey], scope, identifier: email })
      .expect(201);
    return { id, membershipId: await membershipOfStaff(id) };
  }

  beforeAll(async () => {
    world = await startWorld();
    school = await seedSchool(region(), 'p9school', 'owner@p9school.test');
    owner = api(
      world,
      'in',
      (await mfaSession(world, school.ownerEmail, 'in')).token,
      school.tenantId,
    );
    m.owner = (
      await db((trx) =>
        trx
          .selectFrom('app.membership as mm')
          .innerJoin('identity.user_account as u', 'u.id', 'mm.user_id')
          .select('mm.id')
          .where('u.email', '=', school.ownerEmail)
          .executeTakeFirstOrThrow(),
      )
    ).id;
    await owner
      .post('/v1/academic-years', {
        name: 'This year',
        startsOn: addDays(today, -200),
        endsOn: addDays(today, 200),
        isCurrent: true,
      })
      .expect(201);

    const t = await staffMember('Meera Iyer', 'meera@p9school.test', 'class_teacher', {
      type: 'group',
      groupId: school.section8A,
    });
    m.teacher = t.membershipId;
    await owner
      .post(`/v1/members/${m.teacher}/assignments`, {
        roleId: school.roleIds.subject_teacher,
        scope: { type: 'subject_in_group', groupId: school.section8A, subjectId: school.maths },
      })
      .expect(201);
    teacher = await login('meera@p9school.test');

    const w = await staffMember('Ravi Kumar', 'ravi@p9school.test', 'service_worker', {
      type: 'self',
    });
    m.worker = w.membershipId;
    worker = await login('ravi@p9school.test');

    await owner
      .post(`/v1/students/${school.child}/guardians`, {
        guardian: { fullName: 'Asha Rao', email: 'asha@p9school.test', phone: '+919800000001' },
        relationship: 'mother',
      })
      .expect(201);
    const s = await owner.get(`/v1/students/${school.child}`).expect(200);
    guardianId = (s.body.guardians as { id: string }[])[0]!.id;
    await owner
      .post(`/v1/guardians/${guardianId}/invite`, { identifier: 'asha@p9school.test' })
      .expect(201);
    parent = await login('asha@p9school.test');
    m.parent = (
      await db((trx) =>
        trx
          .selectFrom('app.guardian')
          .select('membership_id')
          .where('id', '=', guardianId)
          .executeTakeFirstOrThrow(),
      )
    ).membership_id!;

    await owner
      .post(`/v1/students/${school.child}/invite`, { identifier: 'aarav@p9school.test' })
      .expect(201);
    student = await login('aarav@p9school.test');
  });
  afterAll(async () => world?.close());

  // ------------------------------------------------------------------ notices and credits

  describe('notices, paid channels and credits', () => {
    it('previews a notice with recipient counts and credit estimates', async () => {
      const r = await owner
        .post('/v1/notices/preview', {
          branchId: school.mainBranch,
          audience: ['parents'],
          title: 'Holiday',
          body: 'School is closed on Friday.',
          channels: ['in_app', 'sms'],
        })
        .expect(200);
      expect(r.body.paidChannelsAllowed).toBe(true);
      expect(r.body.withPhone).toBeGreaterThanOrEqual(1);
    });

    it('skips Indian SMS without a DLT template, and stops at zero credits', async () => {
      const n = await owner
        .post('/v1/notices', {
          branchId: school.mainBranch,
          audience: ['parents'],
          title: 'Holiday',
          body: 'School is closed on Friday.',
          channels: ['in_app', 'sms'],
        })
        .expect(201);
      await flush();
      const sms = await db((trx) =>
        trx
          .selectFrom('app.notification')
          .select(['status', 'last_error'])
          .where('channel', '=', 'sms')
          .where('kind', '=', 'notice')
          .execute(),
      );
      expect(sms.length).toBeGreaterThanOrEqual(1);
      expect(sms.every((x) => x.status === 'skipped' && x.last_error === 'no_dlt_template')).toBe(
        true,
      );

      // The parent sees it in the app.
      const list = await parent.get('/v1/notices').expect(200);
      expect(JSON.stringify(list.body)).toContain(n.body.id);

      // With a template but no credits, the SMS waits as no_credit.
      const settings = (await owner.get('/v1/messaging/settings').expect(200)).body;
      await owner
        .put('/v1/messaging/settings', {
          officeHoursMode: settings.officeHoursMode,
          officeHours: settings.officeHours,
          creditWarningLevel: 0,
          smsSenderId: 'PNSCHL',
          dltEntityId: '1101000000001',
          smsTemplates: { notice: '1107000000001' },
          whatsappTemplates: {},
        })
        .expect(200);
      await owner
        .post('/v1/notices', {
          branchId: school.mainBranch,
          audience: ['parents'],
          title: 'Exam',
          body: 'Exams start Monday.',
          channels: ['sms'],
        })
        .expect(201);
      await flush();
      const waiting = await db((trx) =>
        trx
          .selectFrom('app.notification')
          .select('status')
          .where('channel', '=', 'sms')
          .where('status', '=', 'no_credit')
          .execute(),
      );
      expect(waiting.length).toBeGreaterThanOrEqual(1);
      expect(
        (await owner.get('/v1/messaging/credits').expect(200)).body.stoppedForCredits,
      ).toBeTruthy();
    });

    it('adds purchased credits idempotently and deducts per SMS segment', async () => {
      const grant = { channel: 'sms', amount: 5, reason: 'purchase', ref: 'inv-p9-1' };
      await internalCredits(grant).expect(200);
      await internalCredits(grant).expect(200);
      let c = (await owner.get('/v1/messaging/credits').expect(200)).body;
      expect(c.balances.sms).toBe(5);

      const before = region().messages.sent.length;
      await owner
        .post('/v1/notices', {
          branchId: school.mainBranch,
          audience: ['parents'],
          title: 'PTM',
          body: 'PTM on Saturday.',
          channels: ['sms'],
        })
        .expect(201);
      await flush();
      const sent = region()
        .messages.sent.slice(before)
        .filter((x) => x.channel === 'sms');
      expect(sent.length).toBeGreaterThanOrEqual(1);
      expect(sent[0]!.dlt).toBeTruthy();
      c = (await owner.get('/v1/messaging/credits').expect(200)).body;
      expect(c.balances.sms).toBeLessThan(5);
      expect(c.balances.sms).toBeGreaterThanOrEqual(0);
    });

    it('refunds credits when the provider fails', async () => {
      const bal = (await owner.get('/v1/messaging/credits').expect(200)).body.balances
        .sms as number;
      region().messages.failing.add('+919800000001');
      try {
        await owner
          .post('/v1/notices', {
            branchId: school.mainBranch,
            audience: ['parents'],
            title: 'Fail',
            body: 'Will fail.',
            channels: ['sms'],
          })
          .expect(201);
        await flush();
      } finally {
        region().messages.failing.delete('+919800000001');
      }
      const after = (await owner.get('/v1/messaging/credits').expect(200)).body.balances
        .sms as number;
      expect(after).toBe(bal);
      const refunds = await db((trx) =>
        trx.selectFrom('app.credit_txn').select('delta').where('reason', '=', 'refund').execute(),
      );
      expect(refunds.length).toBeGreaterThanOrEqual(1);
    });

    it('never lets concurrent sends spend more credits than the balance', async () => {
      const credits = region().app.get(CreditsService);
      await internalCredits({
        channel: 'whatsapp',
        amount: 7,
        reason: 'grant',
        ref: 'grant-p9-wa',
        note: 'test',
      }).expect(200);
      const results = await Promise.all(
        Array.from({ length: 25 }, () =>
          db((trx) => credits.take(trx, school.tenantId, 'whatsapp', 1, randomUUID())),
        ),
      );
      expect(results.filter((r) => r !== null)).toHaveLength(7);
      const bal = await db((trx) => credits.balances(trx));
      expect(bal.whatsapp).toBe(0);
      const none = await db((trx) =>
        credits.take(trx, school.tenantId, 'whatsapp', 1, randomUUID()),
      );
      expect(none).toBeNull();
    });

    it('lets a Class Rep-style group post only to an enabled class feed, without paid channels', async () => {
      await teacher
        .post('/v1/notices', {
          kind: 'post',
          groupId: school.section8A,
          body: 'Bring art supplies.',
        })
        .expect(409);
      await teacher.put(`/v1/class-feeds/${school.section8A}`, { enabled: true }).expect(200);
      const p = await teacher
        .post('/v1/notices', {
          kind: 'post',
          groupId: school.section8A,
          body: 'Bring art supplies.',
          channels: ['sms'],
        })
        .expect(201);
      const n = await db((trx) =>
        trx
          .selectFrom('app.notice')
          .select('channels')
          .where('id', '=', p.body.id)
          .executeTakeFirstOrThrow(),
      );
      expect(n.channels).not.toContain('sms');
      const feed = await student
        .get(`/v1/notices?kind=post&groupId=${school.section8A}`)
        .expect(200);
      expect(JSON.stringify(feed.body)).toContain(p.body.id);
    });
  });

  // ------------------------------------------------------------------ chat

  describe('teacher-parent chat', () => {
    let conversationId = '';
    it('lets a parent message their child’s teacher, and the teacher reply', async () => {
      const contacts = await parent
        .get(`/v1/messages/contacts?studentId=${school.child}`)
        .expect(200);
      expect(contacts.body.teachers.map((t: { membershipId: string }) => t.membershipId)).toContain(
        m.teacher,
      );
      const c = await parent
        .post('/v1/messages/conversations', {
          studentId: school.child,
          staffMembershipId: m.teacher,
        })
        .expect(201);
      conversationId = c.body.id;
      await parent
        .post(`/v1/messages/conversations/${conversationId}/messages`, {
          body: 'Is homework due Monday?',
        })
        .expect(201);
      const inbox = await teacher.get('/v1/messages/conversations').expect(200);
      expect(JSON.stringify(inbox.body)).toContain(conversationId);
      await teacher
        .post(`/v1/messages/conversations/${conversationId}/messages`, { body: 'Yes, Monday.' })
        .expect(201);
      const thread = await parent.get(`/v1/messages/conversations/${conversationId}`).expect(200);
      expect(JSON.stringify(thread.body)).toContain('Yes, Monday.');
    });

    it('blocks parents outside office hours in block mode', async () => {
      // Office hours that are never open now: a one-minute window a day away.
      const settings = (await owner.get('/v1/messaging/settings').expect(200)).body;
      const wd = ((new Date().getUTCDay() + 2) % 7) + 1;
      await owner
        .put('/v1/messaging/settings', {
          ...pick(settings),
          officeHoursMode: 'block',
          officeHours: [{ weekday: wd, start: '03:00', end: '03:01' }],
        })
        .expect(200);
      const r = await parent
        .post(`/v1/messages/conversations/${conversationId}/messages`, { body: 'Late question' })
        .expect(409);
      expect(r.body.error.code).toBe('outside_office_hours');
      await owner
        .put('/v1/messaging/settings', {
          ...pick(settings),
          officeHoursMode: 'hold',
          officeHours: [],
        })
        .expect(200);
    });

    it('lets the teacher report a message and a moderator hide it', async () => {
      const msg = await parent
        .post(`/v1/messages/conversations/${conversationId}/messages`, { body: 'Rude words' })
        .expect(201);
      await teacher
        .post(`/v1/messages/chat/${msg.body.id}/report`, { reason: 'Inappropriate language' })
        .expect(200);
      const queue = await owner.get('/v1/messages/moderation').expect(200);
      expect(JSON.stringify(queue.body)).toContain(msg.body.id);
      await owner
        .post(`/v1/messages/chat/${msg.body.id}/hide`, { reason: 'Breaks the code of conduct' })
        .expect(200);
      const thread = await parent.get(`/v1/messages/conversations/${conversationId}`).expect(200);
      expect(JSON.stringify(thread.body)).not.toContain('Rude words');
    });
  });

  // ------------------------------------------------------------------ calendar and PTM

  describe('calendar and PTMs', () => {
    it('creates a PTM, lets a parent book one slot per teacher, and reminds a day ahead', async () => {
      const start = new Date(Date.now() + 20 * 3600_000);
      start.setUTCMinutes(0, 0, 0);
      const e = await owner
        .post('/v1/events', {
          kind: 'ptm',
          title: 'Term PTM',
          groupId: school.section8A,
          startsAt: start.toISOString(),
          endsAt: new Date(start.getTime() + 3600_000).toISOString(),
          slotMinutes: 15,
        })
        .expect(201);
      await owner
        .post(`/v1/events/${e.body.id}/ptm-teachers`, { membershipIds: [m.teacher] })
        .expect(201);
      const detail = await parent.get(`/v1/events/${e.body.id}`).expect(200);
      expect(detail.body.ptm).toBeTruthy();
      const slots = await db((trx) =>
        trx
          .selectFrom('app.ptm_slot')
          .select('id')
          .where('event_id', '=', e.body.id)
          .orderBy('starts_at')
          .execute(),
      );
      expect(slots).toHaveLength(4);
      await parent
        .post(`/v1/ptm-slots/${slots[0]!.id}/book`, { studentId: school.child })
        .expect(200);
      const second = await parent.post(`/v1/ptm-slots/${slots[1]!.id}/book`, {
        studentId: school.child,
      });
      expect([409, 400]).toContain(second.status);

      const clock = region().app.get(CommsClockService);
      const r = await clock.tickTenant(school.tenantId);
      expect(r.reminders).toBe(1);
      expect((await clock.tickTenant(school.tenantId)).reminders).toBe(0);
      const cal = await parent.get(`/v1/events?from=${today}&to=${addDays(today, 3)}`).expect(200);
      expect(JSON.stringify(cal.body)).toContain('Term PTM');
    });
  });

  // ------------------------------------------------------------------ homework

  describe('homework and the library', () => {
    let hw = '';
    it('lets the subject teacher set and publish homework, notifying students and parents', async () => {
      const r = await teacher
        .post('/v1/assignments', {
          groupId: school.section8A,
          subjectId: school.maths,
          title: 'Fractions worksheet',
          instructions: 'Do 1-10.',
          dueAt: new Date(Date.now() + 3 * 86_400_000).toISOString(),
          maxMarks: 10,
        })
        .expect(201);
      hw = r.body.id;
      expect((await student.get('/v1/assignments').expect(200)).body.assignments).toHaveLength(0);
      const p = await teacher.post(`/v1/assignments/${hw}/publish`).expect(200);
      expect(p.body.notified).toBeGreaterThanOrEqual(2);
      expect(JSON.stringify((await student.get('/v1/assignments').expect(200)).body)).toContain(hw);
      expect(JSON.stringify((await parent.get('/v1/assignments').expect(200)).body)).toContain(hw);
    });

    it('takes a submission, grades it within max marks, and shows the parent', async () => {
      await parent.post(`/v1/assignments/${hw}/submit`, { body: 'Mine' }).expect(403);
      const s = await student
        .post(`/v1/assignments/${hw}/submit`, { body: 'Answers 1-10' })
        .expect(201);
      expect(s.body.late).toBe(false);
      const subs = await teacher.get(`/v1/assignments/${hw}/submissions`).expect(200);
      expect(
        subs.body.students.find((x: { studentId: string }) => x.studentId === school.child)
          .submission.status,
      ).toBe('submitted');
      await teacher
        .post(`/v1/submissions/${s.body.id}/grade`, { action: 'grade', marks: 11 })
        .expect(400);
      await teacher
        .post(`/v1/submissions/${s.body.id}/grade`, { action: 'grade', marks: 9, feedback: 'Good' })
        .expect(200);
      await student.post(`/v1/assignments/${hw}/submit`, { body: 'Again' }).expect(409);
      const view = await parent.get(`/v1/assignments/${hw}`).expect(200);
      expect(view.body.students[0].submission.marks).toBe(9);
    });

    it('keeps study material by subject', async () => {
      await teacher
        .post('/v1/materials', {
          subjectId: school.maths,
          groupId: school.section8A,
          title: 'Fractions video',
          url: 'https://videos.example.com/f',
        })
        .expect(201);
      const list = await student.get(`/v1/materials?subjectId=${school.maths}`).expect(200);
      expect(list.body.materials.map((x: { title: string }) => x.title)).toContain(
        'Fractions video',
      );
      expect(
        (await teacher.get(`/v1/library/recordings?subjectId=${school.maths}`).expect(200)).body,
      ).toHaveProperty('recordings');
    });
  });

  // ------------------------------------------------------------------ operations

  describe('service tasks and the visitor log', () => {
    it('assigns a task to a worker, who must add a photo to finish it', async () => {
      const workers = await owner
        .get(`/v1/service-tasks/workers?branchId=${school.mainBranch}`)
        .expect(200);
      expect(workers.body.workers.map((x: { membershipId: string }) => x.membershipId)).toContain(
        m.worker,
      );
      const t = await owner
        .post('/v1/service-tasks', {
          branchId: school.mainBranch,
          title: 'Fix fan in 8A',
          category: 'electrical',
          priority: 'high',
          assigneeMembershipId: m.worker,
        })
        .expect(201);
      const mine = await worker.get('/v1/service-tasks?mine=1').expect(200);
      expect(mine.body.tasks.map((x: { id: string }) => x.id)).toContain(t.body.id);
      await worker.post(`/v1/service-tasks/${t.body.id}/action`, { action: 'start' }).expect(200);
      const noPhoto = await worker
        .post(`/v1/service-tasks/${t.body.id}/action`, { action: 'done', note: 'Fixed' })
        .expect(400);
      expect(noPhoto.body.error.code).toBe('photo_required');
      const up = await worker
        .upload('/v1/uploads?purpose=task', PNG, 'image/png', 'fan.png')
        .expect(201);
      await worker
        .post(`/v1/service-tasks/${t.body.id}/action`, {
          action: 'done',
          note: 'Fixed',
          fileIds: [up.body.fileId],
        })
        .expect(200);
      const d = await owner.get(`/v1/service-tasks/${t.body.id}`).expect(200);
      expect(d.body.status).toBe('done');
      expect(d.body.history.map((h: { kind: string }) => h.kind)).toEqual([
        'created',
        'assigned',
        'started',
        'done',
      ]);
      expect(d.body.history[3].files).toHaveLength(1);
      // Someone else's task is not visible to the worker.
      const other = await owner
        .post('/v1/service-tasks', { branchId: school.mainBranch, title: 'Paint wall' })
        .expect(201);
      await worker.get(`/v1/service-tasks/${other.body.id}`).expect(404);
    });

    it('checks visitors in and out, and exports the log', async () => {
      const v = await owner
        .post('/v1/visitors', {
          branchId: school.mainBranch,
          name: 'Courier',
          purpose: 'Delivery',
          phone: '+919800000099',
          studentId: school.child,
        })
        .expect(201);
      let inside = await owner
        .get(`/v1/visitors?branchId=${school.mainBranch}&inside=1`)
        .expect(200);
      expect(inside.body.visitors.map((x: { id: string }) => x.id)).toContain(v.body.id);
      await owner.post(`/v1/visitors/${v.body.id}/checkout`).expect(200);
      inside = await owner.get(`/v1/visitors?branchId=${school.mainBranch}&inside=1`).expect(200);
      expect(inside.body.visitors).toHaveLength(0);
      const csv = await owner
        .get(`/v1/visitors?branchId=${school.mainBranch}&format=csv`)
        .expect(200);
      expect(csv.text).toContain('Courier');
      await teacher.get(`/v1/visitors?branchId=${school.mainBranch}`).expect(403);
    });
  });

  // ------------------------------------------------------------------ reports

  describe('reports and schedules', () => {
    it('lists the catalogue by permission and downloads PDF, Excel and CSV', async () => {
      const cat = await owner.get('/v1/reports').expect(200);
      expect(cat.body.reports.map((r: { key: string }) => r.key)).toEqual(
        expect.arrayContaining([
          'attendance_summary',
          'student_strength',
          'fee_collection',
          'fee_dues',
          'fee_defaulters',
          'assignment_completion',
          'service_tasks',
          'visitor_log',
        ]),
      );
      const json = await owner.get('/v1/reports/student_strength').expect(200);
      expect(json.body.rows.at(-1)[4]).toBeGreaterThanOrEqual(3);
      const pdf = await owner
        .get('/v1/reports/visitor_log?period=today&format=pdf')
        .buffer(true)
        .expect(200);
      expect(Buffer.from(pdf.body).subarray(0, 4).toString()).toBe('%PDF');
      const xlsx = await owner.get('/v1/reports/student_strength?format=xlsx').expect(200);
      expect(xlsx.headers['content-type']).toContain('spreadsheetml');
      const csv = await owner
        .get('/v1/reports/assignment_completion?period=last_7_days&format=csv')
        .expect(200);
      expect(csv.text).toContain('Completion %');
      await owner.get('/v1/reports/no_such_report').expect(404);
      // A class teacher sees the class's attendance report but not fee reports.
      const tcat = await teacher.get('/v1/reports').expect(200);
      expect(tcat.body.reports.map((r: { key: string }) => r.key)).not.toContain('fee_dues');
      await teacher.get('/v1/reports/fee_dues').expect(403);
    });

    it('emails a scheduled report to members who may see it, and pauses when the owner loses access', async () => {
      const opts = await owner
        .get('/v1/report-schedules/recipients?reportKey=student_strength')
        .expect(200);
      expect(opts.body.recipients.map((r: { membershipId: string }) => r.membershipId)).toContain(
        m.owner,
      );
      expect(
        opts.body.recipients.map((r: { membershipId: string }) => r.membershipId),
      ).not.toContain(m.parent);
      await owner
        .post('/v1/report-schedules', {
          reportKey: 'student_strength',
          format: 'csv',
          frequency: 'daily',
          hour: 7,
          recipients: [m.parent],
        })
        .expect(400);
      const s = await owner
        .post('/v1/report-schedules', {
          reportKey: 'student_strength',
          format: 'pdf',
          frequency: 'weekly',
          weekday: 1,
          hour: 7,
          recipients: [m.owner],
        })
        .expect(201);
      const before = region().messages.sent.length;
      expect((await owner.post(`/v1/report-schedules/${s.body.id}/run`).expect(200)).body.ran).toBe(
        1,
      );
      const mail = region()
        .messages.sent.slice(before)
        .find((x) => x.template === 'scheduled_report');
      expect(mail?.to).toBe(school.ownerEmail);
      expect(mail?.attachments?.[0]?.contentType).toBe('application/pdf');
      const list = await owner.get('/v1/report-schedules').expect(200);
      expect(list.body.schedules[0].runs[0].status).toBe('sent');

      // A schedule owned by someone who no longer holds the report's permission pauses.
      const teacherSchedule = await db((trx) =>
        trx
          .insertInto('app.report_schedule')
          .values({
            tenant_id: school.tenantId,
            report_key: 'fee_dues',
            params: '{}',
            format: 'csv',
            frequency: 'daily',
            hour: 7,
            recipients: [m.teacher],
            owner_membership_id: m.teacher,
            owner_user_id: sql<string>`(select user_id from app.membership where id = ${m.teacher})`,
            next_run_at: new Date(Date.now() - 1000),
          })
          .returning('id')
          .executeTakeFirstOrThrow(),
      );
      await region().app.get(CommsClockService).tickTenant(school.tenantId);
      const paused = await db((trx) =>
        trx
          .selectFrom('app.report_schedule')
          .select(['status', 'paused_reason'])
          .where('id', '=', teacherSchedule.id)
          .executeTakeFirstOrThrow(),
      );
      expect(paused.status).toBe('paused');
      const note = await db((trx) =>
        trx
          .selectFrom('app.notification')
          .select('id')
          .where('kind', '=', 'report_paused')
          .where('membership_id', '=', m.teacher)
          .execute(),
      );
      expect(note.length).toBeGreaterThanOrEqual(1);
    });
  });

  // ------------------------------------------------------------------ dashboards

  describe('dashboards', () => {
    it('returns the widgets each role may see', async () => {
      const o = await owner.get('/v1/dashboard?fresh=1').expect(200);
      expect(o.body.branches.length).toBe(2);
      expect(o.body.branches[0]).toHaveProperty('fees');
      const t = await teacher.get('/v1/dashboard?fresh=1').expect(200);
      expect(t.body.branches).toBeNull();
      expect(t.body.teacher).toBeTruthy();
      const p = await parent.get('/v1/dashboard?fresh=1').expect(200);
      expect(p.body.branches).toBeNull();
      expect(p.body.children).toHaveLength(1);
      expect(p.body.children[0].latestResult).toBeNull();
      const lite = await parent.get('/v1/dashboard?lite=1&fresh=1').expect(200);
      expect(typeof lite.body.everyone.upcomingEvents).toBe('number');
      const w = await worker.get('/v1/dashboard').expect(200);
      expect(w.body.children).toBeNull();
    });

    it('loads under 2 s at p95 with 5,000 students and 30 days of attendance and fees', async () => {
      await db(async (trx) => {
        const t = school.tenantId;
        // 50 sections of 100 students under one class.
        await sql`
          with c as (
            insert into app.academic_group (tenant_id, branch_id, kind, name)
            values (${t}, ${school.mainBranch}, 'class', 'Class 9') returning id
          )
          insert into app.academic_group (tenant_id, branch_id, kind, name, parent_id)
          select ${t}, ${school.mainBranch}, 'section', '9-' || g, c.id from c, generate_series(1, 50) g`.execute(
          trx,
        );
        await sql`
          insert into app.student (tenant_id, branch_id, group_id, full_name, gender)
          select ${t}, ${school.mainBranch}, s.id, 'Student ' || s.name || '-' || n,
                 case when n % 2 = 0 then 'female' else 'male' end
            from app.academic_group s, generate_series(1, 100) n
           where s.name like '9-%'`.execute(trx);
        await sql`
          insert into app.attendance_session (tenant_id, branch_id, group_id, on_date, kind, locks_at, updated_at)
          select ${t}, ${school.mainBranch}, s.id, (${today}::date - d), 'daily', now(), now()
            from app.academic_group s, generate_series(0, 29) d
           where s.name like '9-%'`.execute(trx);
        await sql`
          insert into app.attendance_record (tenant_id, session_id, student_id, status, changed_in_version, updated_at)
          select ${t}, ses.id, st.id, case when random() < 0.9 then 'present' else 'absent' end, 1, now()
            from app.attendance_session ses join app.student st on st.group_id = ses.group_id
           where ses.kind = 'daily'`.execute(trx);
        await sql`
          insert into app.fee_invoice (tenant_id, branch_id, student_id, title, due_on, currency, gross_minor, updated_at)
          select ${t}, ${school.mainBranch}, id, 'Term fee', (${today}::date - 10), 'INR', 500000, now()
            from app.student where full_name like 'Student 9-%'`.execute(trx);
        await sql`
          insert into app.fee_payment (tenant_id, branch_id, student_id, amount_minor, currency, mode, method, source,
                                       paid_on, receipt_no, idempotency_key)
          select ${t}, ${school.mainBranch}, id, 250000, 'INR', 'bypass', 'cash', 'manual',
                 (${today}::date - (row_number() over () % 30)::int), 'P9-' || row_number() over (), 'p9-seed-' || id
            from app.student where full_name like 'Student 9-%' and gender = 'female'`.execute(trx);
        await sql`analyze`.execute(trx);
      });
      const count = await db((trx) =>
        trx
          .selectFrom('app.student')
          .select((eb) => eb.fn.countAll<string>().as('n'))
          .executeTakeFirstOrThrow(),
      );
      expect(Number(count.n)).toBeGreaterThanOrEqual(5000);

      const times: number[] = [];
      for (let i = 0; i < 50; i++) {
        const c = i % 2 === 0 ? owner : parent;
        const t0 = performance.now();
        await c.get('/v1/dashboard?fresh=1').expect(200);
        times.push(performance.now() - t0);
      }
      times.sort((a, b) => a - b);
      const p95 = times[Math.ceil(times.length * 0.95) - 1]!;
      console.log(`dashboard p95 ${p95.toFixed(0)} ms (median ${times[25]!.toFixed(0)} ms)`);
      expect(p95).toBeLessThan(2000);
      const o = await owner.get('/v1/dashboard').expect(200);
      const main = o.body.branches.find(
        (b: { branchId: string }) => b.branchId === school.mainBranch,
      );
      expect(main.students).toBeGreaterThanOrEqual(5000);
      expect(main.attendance.rate).toBeGreaterThan(80);
      expect(main.fees.defaulters).toBeGreaterThanOrEqual(5000);
    });
  });
  // Last on purpose: starting the billing side gives the school a trial subscription, and
  // its entitlements push narrows the plan's modules for everything after it.
  describe('credit packs', () => {
    it('sells credit packs through billing, and pushes paid and granted credits to the region once', async () => {
      await world.control.db.owner
        .updateTable('platform.addon')
        .set({ one_time_usd_minor: '1200' })
        .where('key', '=', 'sms_credits')
        .execute();
      // The seed provisions the region only; start the billing side as signup would.
      const subs = world.control.app.get(SubscriptionsService);
      await subs.ensure({
        tenantId: school.tenantId,
        region: 'in',
        country: 'IN',
        legalName: 'P9 School',
        isDemo: false,
      });
      await world.billing.tick({ daily: true });
      const packs = await owner.get('/v1/billing/credit-packs').expect(200);
      expect(packs.body.map((p: { key: string }) => p.key)).toContain('sms_credits');
      await owner
        .post('/v1/billing/account', {
          legalName: 'P9 School Trust',
          addressLine1: '1 Main Road',
          city: 'Pune',
          stateCode: '27',
          postalCode: '411001',
          gstin: null,
          billingEmail: 'accounts@p9school.test',
          billingPhone: null,
        })
        .expect(204);
      const q = await owner
        .post('/v1/billing/addon-quotes', { addonKey: 'sms_credits', quantity: 2 })
        .expect(201);
      expect(q.body.credits).toEqual({ sms: 2000 });
      const accept = await owner
        .post(`/v1/billing/quotes/${q.body.id}/accept`, {
          returnUrl: 'http://localhost:3000/billing',
        })
        .expect(200);
      expect(accept.body.invoiceId).toBeTruthy();
      const before = (await owner.get('/v1/messaging/credits').expect(200)).body.balances
        .sms as number;
      const settlement = {
        gateway: 'simulated' as const,
        paymentRef: 'p9-pack-1',
        amountMinor: BigInt(q.body.totalMinor),
        currency: q.body.currency,
        method: null,
      };
      expect(await subs.settle(accept.body.invoiceId, settlement)).toBe(true);
      expect(await subs.settle(accept.body.invoiceId, settlement)).toBe(false);
      let after = (await owner.get('/v1/messaging/credits').expect(200)).body;
      expect(after.balances.sms).toBe(before + 2000);
      const inv = await owner.get(`/v1/billing/invoices/${accept.body.invoiceId}`).expect(200);
      expect(inv.body.kind).toBe('addon');

      // A Super Admin grant, with a reason, reaches the region once.
      const admin = await staffLogin(
        world,
        await createStaff(world, 'root@p9.test', ['super_admin']),
      );
      await admin
        .post(`/v1/tenants/${school.tenantId}/billing/credits`, {
          channel: 'sms',
          amount: 50,
          reason: 'x',
        })
        .expect(400);
      await admin
        .post(`/v1/tenants/${school.tenantId}/billing/credits`, {
          channel: 'sms',
          amount: 50,
          reason: 'Goodwill for outage',
        })
        .expect(201);
      const grants = await admin.get(`/v1/tenants/${school.tenantId}/billing/credits`).expect(200);
      expect(grants.body.every((g: { pushed_at: string | null }) => g.pushed_at)).toBe(true);
      await world.billing.tick({ daily: false });
      after = (await owner.get('/v1/messaging/credits').expect(200)).body;
      expect(after.balances.sms).toBe(before + 2050);
    });
  });
});

/** The settings body PUT expects, from what GET returned. */
function pick(s: Record<string, unknown>) {
  return {
    officeHoursMode: s.officeHoursMode,
    officeHours: s.officeHours,
    creditWarningLevel: s.creditWarningLevel,
    smsSenderId: s.smsSenderId,
    dltEntityId: s.dltEntityId,
    smsTemplates: s.smsTemplates,
    whatsappTemplates: s.whatsappTemplates,
  };
}

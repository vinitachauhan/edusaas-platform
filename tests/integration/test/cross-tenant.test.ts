import { randomUUID } from 'node:crypto';
import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IS_INTERNAL, IS_PUBLIC, NO_TENANT } from '../../../apps/api/src/authz/decorators';
import { TenantResolver } from '../../../apps/api/src/tenancy/tenant-resolver.service';
import { FxService } from '../../../apps/control-plane/src/billing/fx.service';
import { SubscriptionsService } from '../../../apps/control-plane/src/billing/subscriptions.service';
import {
  api,
  ApiModule,
  otpLogin,
  mfaSession,
  regionSession,
  type SchoolFixture,
  seedSchool,
  startWorld,
  type World,
} from '../src/harness';

interface Route {
  method: 'get' | 'post' | 'patch' | 'put' | 'delete';
  path: string;
  params: string[];
}

const VERBS: Partial<Record<RequestMethod, Route['method']>> = {
  [RequestMethod.GET]: 'get',
  [RequestMethod.POST]: 'post',
  [RequestMethod.PATCH]: 'patch',
  [RequestMethod.PUT]: 'put',
  [RequestMethod.DELETE]: 'delete',
};

/** Every tenant-scoped route of the regional API, read from the controllers' metadata. */
function tenantRoutes(world: World): Route[] {
  const controllers = ApiModule.register(world.apiEnv.in).controllers ?? [];
  const routes: Route[] = [];
  for (const ctrl of controllers) {
    const base = String(Reflect.getMetadata(PATH_METADATA, ctrl) ?? '');
    // IS_INTERNAL holds the caller ('edge' or 'control'); the others hold true.
    const classFlag = (k: string) => !!Reflect.getMetadata(k, ctrl);
    for (const name of Object.getOwnPropertyNames(ctrl.prototype)) {
      const fn = (ctrl.prototype as Record<string, unknown>)[name];
      if (name === 'constructor' || typeof fn !== 'function') continue;
      const sub = Reflect.getMetadata(PATH_METADATA, fn);
      if (sub === undefined) continue;
      const flag = (k: string) => !!Reflect.getMetadata(k, fn) || classFlag(k);
      if (flag(IS_PUBLIC) || flag(IS_INTERNAL) || flag(NO_TENANT)) continue;
      const verb = VERBS[Reflect.getMetadata(METHOD_METADATA, fn) as RequestMethod];
      if (!verb) throw new Error(`Unhandled HTTP method on ${ctrl.name}.${name}`);
      const path = `/${[base, String(sub)].filter((p) => p && p !== '/').join('/')}`.replace(
        /\/+/g,
        '/',
      );
      routes.push({ method: verb, path, params: [...path.matchAll(/:(\w+)/g)].map((m) => m[1]!) });
    }
  }
  return routes;
}

/**
 * Tenant isolation (Flow 3, ADR 0002): an administrator of one tenant must never
 * reach another tenant's data, and the answer must be 404, never 403 (a 403 would
 * confirm the record exists).
 */
describe('cross-tenant isolation', () => {
  let world: World;
  let a: SchoolFixture;
  let b: SchoolFixture;
  let ownerA: ReturnType<typeof api>;
  let ownerB: ReturnType<typeof api>;
  const ids: Record<string, string> = {};
  let routes: Route[];

  beforeAll(async () => {
    world = await startWorld();
    a = await seedSchool(world.regions.in, 'alpha', 'owner@alpha.test');
    b = await seedSchool(world.regions.in, 'beta', 'owner@beta.test');
    ownerA = api(world, 'in', (await mfaSession(world, a.ownerEmail, 'in')).token, a.tenantId);
    ownerB = api(world, 'in', (await mfaSession(world, b.ownerEmail, 'in')).token, b.tenantId);

    // Tenant A records of every kind a route can name.
    await ownerA
      .post('/v1/members', {
        identifier: 'ct@alpha.test',
        displayName: 'CT',
        assignments: [
          { roleId: a.roleIds.class_teacher, scope: { type: 'group', groupId: a.section8A } },
        ],
      })
      .expect(201);
    const rep = await ownerA
      .post('/v1/members', {
        identifier: 'rep@alpha.test',
        displayName: 'Rep',
        assignments: [
          {
            roleId: a.roleIds.class_representative,
            scope: { type: 'group', groupId: a.section8A },
          },
        ],
      })
      .expect(201);
    const ct = api(
      world,
      'in',
      await regionSession(world, await otpLogin(world, 'ct@alpha.test'), 'in'),
      a.tenantId,
    );
    const d = await ct
      .post(`/v1/groups/${a.section8A}/delegations`, {
        granteeMembershipId: rep.body.membershipId,
        permission: 'notices.post',
      })
      .expect(201);

    // Phase 5 records (ADR 0007): calendar, rooms, people, documents, imports, admissions,
    // certificates and consent.
    const year = await ownerA
      .post('/v1/academic-years', {
        name: '2026-27',
        startsOn: '2026-04-01',
        endsOn: '2027-03-31',
        isCurrent: true,
      })
      .expect(201);
    const term = await ownerA
      .post('/v1/terms', {
        academicYearId: year.body.id,
        name: 'Term 1',
        startsOn: '2026-04-01',
        endsOn: '2026-09-30',
      })
      .expect(201);
    const holiday = await ownerA
      .post('/v1/holidays', { name: 'Diwali', startsOn: '2026-11-08' })
      .expect(201);
    const room = await ownerA
      .post('/v1/rooms', { branchId: a.mainBranch, name: 'Lab 1' })
      .expect(201);
    const schedule = await ownerA
      .post('/v1/bell-schedules', { branchId: a.mainBranch, name: 'Weekdays' })
      .expect(201);
    const sibling = await ownerA
      .post('/v1/students', {
        fullName: 'Sibling',
        groupId: a.section8A,
        guardians: [{ fullName: 'Parent A', phone: '+91 9876500000', relationship: 'mother' }],
      })
      .expect(201);
    const profile = await ownerA.get(`/v1/students/${sibling.body.id}`).expect(200);
    const staff = await ownerA
      .post('/v1/staff', { branchId: a.mainBranch, fullName: 'Teacher A' })
      .expect(201);
    const doc = await ownerA
      .upload(
        `/v1/students/${a.child}/documents?category=other`,
        Buffer.from('%PDF-1.4\n%%EOF\n'),
        'application/pdf',
        'a.pdf',
      )
      .expect(201);
    const job = await ownerA
      .upload(
        '/v1/imports?entity=students&mode=validate&branchId=' + a.mainBranch,
        Buffer.from('full_name,group\nX,Class 8/8A\n'),
        'text/csv',
        'a.csv',
      )
      .expect(201);
    await world.regions.in.jobs.idle();
    const enquiry = await ownerA
      .post('/v1/admissions', {
        branchId: a.mainBranch,
        childName: 'Kid',
        guardianName: 'Parent',
        guardianPhone: '+91 9000000001',
      })
      .expect(201);
    const templates = await ownerA.get('/v1/certificate-templates').expect(200);
    const bonafide = templates.body.find((t: { kind: string }) => t.kind === 'bonafide');
    const cert = await ownerA
      .post(`/v1/students/${a.child}/certificates`, { templateId: bonafide.id, reason: 'bank' })
      .expect(201);
    const purposes = await ownerA.get('/v1/consent/purposes').expect(200);

    // Phase 6 records (ADR 0008): a lesson, cover, a register changed after its lock,
    // and an alert to a parent.
    await ownerA
      .put(`/v1/bell-schedules/${schedule.body.id}/periods`, {
        periods: [{ name: 'Period 1', startsAt: '08:00', endsAt: '08:45' }],
      })
      .expect(200);
    const bells = await ownerA.get(`/v1/bell-schedules?branchId=${a.mainBranch}`).expect(200);
    const teacher2 = await ownerA
      .post('/v1/staff', { branchId: a.mainBranch, fullName: 'Teacher A2' })
      .expect(201);
    const slot = await ownerA
      .post('/v1/timetable/slots', {
        groupId: a.section8A,
        weekday: 1,
        periodId: bells.body[0].periods[0].id,
        subjectId: a.maths,
        staffId: staff.body.id,
      })
      .expect(201);
    // Monday 21 December 2026: a past working day, so its registers are locked.
    const monday = '2026-12-21';
    const substitution = await ownerA
      .post('/v1/substitutions', {
        slotId: slot.body.id,
        date: monday,
        substituteStaffId: teacher2.body.id,
      })
      .expect(201);
    const register = await ownerA
      .put('/v1/attendance/sessions', {
        kind: 'period',
        slotId: slot.body.id,
        date: monday,
        reason: 'Entered late',
        records: [{ studentId: sibling.body.id, status: 'absent' }],
      })
      .expect(200);
    const daily = await ownerA
      .put('/v1/attendance/sessions', {
        kind: 'daily',
        groupId: a.section8A,
        date: monday,
        reason: 'Entered late',
        records: [{ studentId: sibling.body.id, status: 'absent' }],
      })
      .expect(200);
    await world.regions.in.notifications.idle();
    const notification = await world.regions.in.asSystem(a.tenantId, (trx) =>
      trx.selectFrom('app.notification').select('id').executeTakeFirstOrThrow(),
    );

    // Billing records (ADR 0005): both tenants subscribe; A has a quote and an invoice.
    const subs = world.control.app.get(SubscriptionsService);
    await world.control.db.owner
      .updateTable('platform.plan_price')
      .set({ unit_usd_minor: '150' })
      .where('plan_key', '=', 'growth')
      .execute();
    await world.control.app.get(FxService).importDaily();
    for (const t of [a, b]) {
      await subs.ensure({
        tenantId: t.tenantId,
        region: 'in',
        country: 'IN',
        legalName: t.tenantId,
      });
      await subs.updateAccount(t.tenantId, { stateCode: '27' });
    }
    const quote = await subs.createQuote(a.tenantId, { planKey: 'growth', cycle: 'monthly' });
    const accepted = await subs.acceptQuote(a.tenantId, quote.id, {
      returnUrl: 'http://localhost:3000/billing',
    });
    const quoteA = await subs.createQuote(a.tenantId, { planKey: 'growth', cycle: 'annual' });

    // Support and data records (ADR 0006): a help request, an export, a privacy request.
    const ticket = await ownerA
      .post('/v1/support/tickets', {
        subject: 'Help',
        body: 'Tenant A question',
        category: 'how_to',
      })
      .expect(201);
    const exportA = await ownerA.post('/v1/org/data/export').expect(201);
    await world.regions.in.jobs.idle();
    const privacyA = await ownerA
      .post('/v1/privacy/mine', { kind: 'access', description: 'My data please' })
      .expect(201);

    // Phase 7 records (ADR 0009): a scheme, a report-card template, an assessment with a
    // paper, a result set, a bank question and an online test.
    const scheme = await ownerA
      .post('/v1/grading/schemes', { name: 'CBSE', templateKey: 'cbse' })
      .expect(201);
    const cardTemplate = await ownerA
      .post('/v1/report-card-templates', { name: 'Default card' })
      .expect(201);
    const assessment = await ownerA
      .post('/v1/assessments', {
        groupId: a.class8,
        name: 'Half-yearly',
        kind: 'exam',
        startsOn: '2026-09-01',
      })
      .expect(201);
    const paper = await ownerA
      .post(`/v1/assessments/${assessment.body.id}/components`, {
        subjectId: a.maths,
        maxMarks: 80,
      })
      .expect(201);
    const resultSet = await ownerA
      .post('/v1/results/sets', {
        groupId: a.class8,
        name: 'Term 1',
        schemeVersionId: scheme.body.versionId,
        assessments: [{ assessmentId: assessment.body.id, weight: 1 }],
      })
      .expect(201);
    const question = await ownerA
      .post('/v1/questions', {
        groupId: a.section8A,
        subjectId: a.maths,
        text: '2 + 2?',
        options: ['3', '4'],
        correct: [1],
      })
      .expect(201);
    const onlineTest = await ownerA
      .post('/v1/online-tests', {
        groupId: a.section8A,
        subjectId: a.maths,
        title: 'Quiz',
        opensAt: '2026-09-01T00:00:00Z',
        closesAt: '2099-09-02T00:00:00Z',
        durationMinutes: 10,
        questions: [{ questionId: question.body.id }],
      })
      .expect(201);

    // Phase 8 records (ADR 0010): fee setup through the API (fees is in every plan); the
    // finance records directly, since finance is an Enterprise module.
    const head = await ownerA.post('/v1/fees/heads', { name: 'Tuition' }).expect(201);
    const structure = await ownerA
      .post('/v1/fees/structures', {
        groupId: a.class8,
        name: 'Class 8 fees',
        instalments: [
          {
            name: 'Term 1',
            dueOn: '2026-06-01',
            lines: [{ headId: head.body.id, amountMinor: 500000 }],
          },
        ],
      })
      .expect(201);
    await ownerA.post(`/v1/fees/structures/${structure.body.id}/apply`, {}).expect(201);
    const concessionType = await ownerA
      .post('/v1/fees/concession-types', { name: 'Sibling', kind: 'percent', value: 10 })
      .expect(201);
    const concession = await ownerA
      .post('/v1/fees/concessions', {
        studentId: a.child,
        typeId: concessionType.body.id,
        reason: 'Sibling',
      })
      .expect(201);
    const gatewayAccount = await ownerA
      .post('/v1/fees/gateway-accounts', { provider: 'simulated', label: 'Test gateway' })
      .expect(201);
    const feePayment = await ownerA
      .post(`/v1/fees/students/${a.child}/payments`, {
        amountMinor: 100000,
        method: 'cash',
        idempotencyKey: 'ct-alpha-cash-1',
      })
      .expect(201);
    const finance = await world.regions.in.asSystem(a.tenantId, async (trx) => {
      const invoice = await trx
        .selectFrom('app.fee_invoice')
        .select(['id', 'student_id'])
        .where('student_id', '=', a.child)
        .executeTakeFirstOrThrow();
      const checkout = await trx
        .insertInto('app.fee_checkout')
        .values({
          tenant_id: a.tenantId,
          student_id: a.child,
          account_id: gatewayAccount.body.id,
          invoice_ids: [invoice.id],
          amount_minor: 1,
          currency: 'INR',
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const account = await trx
        .selectFrom('app.ledger_account')
        .select('id')
        .where('key', '=', 'cash')
        .executeTakeFirstOrThrow();
      const expense = await trx
        .insertInto('app.expense')
        .values({
          tenant_id: a.tenantId,
          category: 'utilities',
          amount_minor: 100,
          currency: 'INR',
          spent_on: '2026-06-01',
          paid_from: 'bank',
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const payout = await trx
        .insertInto('app.payout')
        .values({
          tenant_id: a.tenantId,
          purpose: 'vendor',
          payee_name: 'Vendor',
          amount_minor: 100,
          currency: 'INR',
          mode: 'bypass',
          created_by_user_id: invoice.student_id,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const run = await trx
        .insertInto('app.reconciliation_run')
        .values({
          tenant_id: a.tenantId,
          account_id: gatewayAccount.body.id,
          on_date: '2026-06-01',
          started_at: new Date(),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      return {
        invoice: invoice.id,
        checkout: checkout.id,
        account: account.id,
        expense: expense.id,
        payout: payout.id,
        run: run.id,
      };
    });

    // Phase 9 records (ADR 0011), directly: LMS and operations are Enterprise modules,
    // and chat needs a parent account the seed does not have.
    const comms = await world.regions.in.asSystem(a.tenantId, async (trx) => {
      const m = await trx
        .selectFrom('app.membership')
        .select(['id', 'user_id'])
        .where('id', '=', rep.body.membershipId)
        .executeTakeFirstOrThrow();
      const file = await trx
        .insertInto('app.stored_file')
        .values({
          tenant_id: a.tenantId,
          purpose: 'notice',
          filename: 'a.pdf',
          file_key: `files/${a.tenantId}/uploads/x`,
          content_type: 'application/pdf',
          size_bytes: 10,
          created_by_user_id: m.user_id,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const notice = await trx
        .insertInto('app.notice')
        .values({
          tenant_id: a.tenantId,
          title: 'A notice',
          body: 'Body',
          audience: [],
          channels: ['in_app'],
          author_user_id: m.user_id,
          author_name: 'Owner',
          published_at: new Date(),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const conversation = await trx
        .insertInto('app.conversation')
        .values({
          tenant_id: a.tenantId,
          student_id: a.child,
          staff_membership_id: m.id,
          guardian_id: profile.body.guardians[0].id,
          guardian_membership_id: m.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const message = await trx
        .insertInto('app.chat_message')
        .values({
          tenant_id: a.tenantId,
          conversation_id: conversation.id,
          sender_membership_id: m.id,
          sender_side: 'guardian',
          body: 'Hello',
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const event = await trx
        .insertInto('app.calendar_event')
        .values({
          tenant_id: a.tenantId,
          kind: 'ptm',
          title: 'PTM',
          audience: ['parents', 'staff'],
          starts_at: new Date('2099-01-10T04:00:00Z'),
          ends_at: new Date('2099-01-10T08:00:00Z'),
          slot_minutes: 10,
          created_by_user_id: m.user_id,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const slot = await trx
        .insertInto('app.ptm_slot')
        .values({
          tenant_id: a.tenantId,
          event_id: event.id,
          staff_membership_id: m.id,
          starts_at: new Date('2099-01-10T04:00:00Z'),
          ends_at: new Date('2099-01-10T04:10:00Z'),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const homework = await trx
        .insertInto('app.assignment')
        .values({
          tenant_id: a.tenantId,
          branch_id: a.mainBranch,
          group_id: a.section8A,
          subject_id: a.maths,
          title: 'Homework',
          due_at: new Date('2099-01-10T04:00:00Z'),
          status: 'published',
          created_by_user_id: m.user_id,
          author_name: 'Owner',
          updated_at: new Date(),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const submission = await trx
        .insertInto('app.assignment_submission')
        .values({
          tenant_id: a.tenantId,
          assignment_id: homework.id,
          student_id: a.child,
          body: 'Done',
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const material = await trx
        .insertInto('app.material')
        .values({
          tenant_id: a.tenantId,
          branch_id: a.mainBranch,
          subject_id: a.maths,
          title: 'Notes',
          kind: 'link',
          url: 'https://example.com/notes',
          created_by_user_id: m.user_id,
          author_name: 'Owner',
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const task = await trx
        .insertInto('app.service_task')
        .values({
          tenant_id: a.tenantId,
          branch_id: a.mainBranch,
          title: 'Fix fan',
          raised_by_user_id: m.user_id,
          updated_at: new Date(),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const visitor = await trx
        .insertInto('app.visitor')
        .values({
          tenant_id: a.tenantId,
          branch_id: a.mainBranch,
          name: 'Visitor',
          purpose: 'Meeting',
          checked_in_at: new Date(),
          checked_in_by_user_id: m.user_id,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const reportSchedule = await trx
        .insertInto('app.report_schedule')
        .values({
          tenant_id: a.tenantId,
          report_key: 'student_strength',
          params: '{}',
          format: 'csv',
          frequency: 'daily',
          hour: 7,
          recipients: [m.id],
          owner_membership_id: m.id,
          owner_user_id: m.user_id,
          next_run_at: new Date('2099-01-01T00:00:00Z'),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      // Phase 10 (ADR 0012): a live class and one of its recorded tracks, failed QC so
      // that retry would act on it if the lookup let tenant B through.
      const live = await trx
        .insertInto('app.live_session')
        .values({
          tenant_id: a.tenantId,
          branch_id: a.mainBranch,
          group_id: a.section8A,
          subject_id: a.maths,
          on_date: '2099-01-10',
          scheduled_start: new Date('2099-01-10T04:00:00Z'),
          scheduled_end: new Date('2099-01-10T04:45:00Z'),
          started_at: new Date('2099-01-10T04:00:00Z'),
          started_by_user_id: m.user_id,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const track = await trx
        .insertInto('app.media_track')
        .values({
          tenant_id: a.tenantId,
          session_id: live.id,
          kind: 'camera',
          source: 'camera',
          track_sid: 'TR_cross_tenant',
          status: 'qc_failed',
          qc_status: 'failed',
          raw_key: `media/${a.tenantId}/${live.id}/raw/camera.webm`,
          started_at: new Date('2099-01-10T04:00:00Z'),
          updated_at: new Date(),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      // Phase 11 (ADR 0013): a shift, a leave type and request, an appraisal, and a
      // computed payroll run with one draft payslip.
      const shift = await trx
        .insertInto('app.shift')
        .values({
          tenant_id: a.tenantId,
          branch_id: a.mainBranch,
          name: 'Day',
          starts_at: '09:00',
          ends_at: '17:00',
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const leaveType = await trx
        .insertInto('app.leave_type')
        .values({
          tenant_id: a.tenantId,
          code: 'CL',
          name: 'Casual',
          paid: true,
          annual_days: 12,
          carry_forward_max: 0,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const leave = await trx
        .insertInto('app.leave_request')
        .values({
          tenant_id: a.tenantId,
          staff_id: staff.body.id,
          leave_type_id: leaveType.id,
          starts_on: '2099-01-10',
          ends_on: '2099-01-10',
          days: 1,
          requested_by_user_id: m.user_id,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const appraisal = await trx
        .insertInto('app.appraisal')
        .values({
          tenant_id: a.tenantId,
          staff_id: staff.body.id,
          period: '2026',
          reviewer_user_id: m.user_id,
          reviewer_name: 'Owner',
          updated_at: new Date(),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const run = await trx
        .insertInto('app.payroll_run')
        .values({
          tenant_id: a.tenantId,
          period_start: '2026-01-01',
          currency: 'INR',
          status: 'computed',
          created_by_user_id: m.user_id,
          computed_by_user_id: m.user_id,
          updated_at: new Date(),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const payslip = await trx
        .insertInto('app.payslip')
        .values({
          tenant_id: a.tenantId,
          run_id: run.id,
          staff_id: staff.body.id,
          branch_id: a.mainBranch,
          period_start: '2026-01-01',
          currency: 'INR',
          days_in_period: 31,
          days_employed: 31,
          payable_days: 31,
          lines: '[]',
          gross_minor: 100,
          statutory_minor: 0,
          other_deductions_minor: 0,
          net_minor: 100,
          provider: 'simulated',
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      // Phase 12 (ADR 0014): a device and enrolment, a vehicle, route, stop, assignment and
      // trip, a hostel room, bed and allocation, a library loan, an inventory item.
      const device = await trx
        .insertInto('app.device')
        .values({
          tenant_id: a.tenantId,
          branch_id: a.mainBranch,
          name: 'Gate',
          kind: 'attendance',
          key_prefix: 'crosstnt',
          key_hash: Buffer.alloc(32, 7),
          created_by_user_id: m.user_id,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      // Phase 13 (ADR 0015): an API key.
      const apiKey = await trx
        .insertInto('app.api_key')
        .values({
          tenant_id: a.tenantId,
          name: 'Cross-tenant',
          role_id: a.roleIds.accountant!,
          scope_type: 'tenant',
          key_prefix: 'crossapi',
          key_hash: Buffer.alloc(32, 9),
          created_by_user_id: m.user_id,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const enrolment = await trx
        .insertInto('app.device_enrolment')
        .values({ tenant_id: a.tenantId, branch_id: a.mainBranch, code: '1', student_id: a.child })
        .returning('id')
        .executeTakeFirstOrThrow();
      const vehicle = await trx
        .insertInto('app.vehicle')
        .values({
          tenant_id: a.tenantId,
          branch_id: a.mainBranch,
          registration_no: 'X1',
          capacity: 9,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const route = await trx
        .insertInto('app.transport_route')
        .values({
          tenant_id: a.tenantId,
          branch_id: a.mainBranch,
          name: 'R1',
          updated_at: new Date(),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const stop = await trx
        .insertInto('app.route_stop')
        .values({
          tenant_id: a.tenantId,
          route_id: route.id,
          seq: 1,
          name: 'S',
          latitude: 0,
          longitude: 0,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const ride = await trx
        .insertInto('app.transport_assignment')
        .values({
          tenant_id: a.tenantId,
          student_id: a.child,
          route_id: route.id,
          stop_id: stop.id,
          starts_on: '2026-01-01',
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const trip = await trx
        .insertInto('app.trip')
        .values({
          tenant_id: a.tenantId,
          route_id: route.id,
          direction: 'pickup',
          on_date: '2099-01-10',
          source: 'console',
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const hostel = await trx
        .insertInto('app.hostel')
        .values({ tenant_id: a.tenantId, branch_id: a.mainBranch, name: 'H', kind: 'mixed' })
        .returning('id')
        .executeTakeFirstOrThrow();
      const hostelRoom = await trx
        .insertInto('app.hostel_room')
        .values({ tenant_id: a.tenantId, hostel_id: hostel.id, name: '1' })
        .returning('id')
        .executeTakeFirstOrThrow();
      const bed = await trx
        .insertInto('app.hostel_bed')
        .values({ tenant_id: a.tenantId, room_id: hostelRoom.id, label: 'A' })
        .returning('id')
        .executeTakeFirstOrThrow();
      const allocation = await trx
        .insertInto('app.hostel_allocation')
        .values({
          tenant_id: a.tenantId,
          hostel_id: hostel.id,
          bed_id: bed.id,
          student_id: a.child,
          starts_on: '2026-01-01',
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const hostelVisitor = await trx
        .insertInto('app.visitor')
        .values({
          tenant_id: a.tenantId,
          branch_id: a.mainBranch,
          hostel_id: hostel.id,
          name: 'V',
          purpose: 'P',
          checked_in_at: new Date(),
          checked_in_by_user_id: m.user_id,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const title = await trx
        .insertInto('app.library_title')
        .values({ tenant_id: a.tenantId, branch_id: a.mainBranch, title: 'T' })
        .returning('id')
        .executeTakeFirstOrThrow();
      const copy = await trx
        .insertInto('app.library_copy')
        .values({
          tenant_id: a.tenantId,
          title_id: title.id,
          accession_no: 'A1',
          status: 'on_loan',
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const loan = await trx
        .insertInto('app.library_loan')
        .values({
          tenant_id: a.tenantId,
          copy_id: copy.id,
          branch_id: a.mainBranch,
          student_id: a.child,
          issued_by_user_id: m.user_id,
          due_on: '2099-01-10',
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const item = await trx
        .insertInto('app.inventory_item')
        .values({ tenant_id: a.tenantId, branch_id: a.mainBranch, name: 'I', kind: 'consumable' })
        .returning('id')
        .executeTakeFirstOrThrow();
      // Phase 14: a canteen item, a menu, and a pre-ordered sale paid in cash.
      const canteenItem = await trx
        .insertInto('app.canteen_item')
        .values({
          tenant_id: a.tenantId,
          branch_id: a.mainBranch,
          name: 'Thali',
          category: 'Meals',
          price_minor: 100,
          food_type: 'veg',
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const menu = await trx
        .insertInto('app.canteen_menu')
        .values({
          tenant_id: a.tenantId,
          branch_id: a.mainBranch,
          menu_date: '2099-01-10',
          slot: 'lunch',
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const canteenSale = await trx
        .insertInto('app.canteen_sale')
        .values({
          tenant_id: a.tenantId,
          branch_id: a.mainBranch,
          student_id: a.child,
          pay_method: 'cash',
          total_minor: 100,
          currency: 'INR',
          sale_date: '2099-01-10',
          sold_at: new Date(),
          idempotency_key: 'ct-alpha-canteen-1',
          by_user_id: randomUUID(),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const preorder = await trx
        .insertInto('app.canteen_preorder')
        .values({
          tenant_id: a.tenantId,
          menu_id: menu.id,
          sale_id: canteenSale.id,
          student_id: a.child,
          placed_by_user_id: randomUUID(),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      return {
        canteenItem: canteenItem.id,
        menu: menu.id,
        canteenSale: canteenSale.id,
        preorder: preorder.id,
        device: device.id,
        apiKey: apiKey.id,
        enrolment: enrolment.id,
        vehicle: vehicle.id,
        route: route.id,
        ride: ride.id,
        trip: trip.id,
        hostel: hostel.id,
        hostelRoom: hostelRoom.id,
        allocation: allocation.id,
        hostelVisitor: hostelVisitor.id,
        title: title.id,
        copy: copy.id,
        loan: loan.id,
        item: item.id,
        shift: shift.id,
        leaveType: leaveType.id,
        leave: leave.id,
        appraisal: appraisal.id,
        run: run.id,
        payslip: payslip.id,
        live: live.id,
        track: track.id,
        file: file.id,
        notice: notice.id,
        conversation: conversation.id,
        message: message.id,
        event: event.id,
        slot: slot.id,
        homework: homework.id,
        submission: submission.id,
        material: material.id,
        task: task.id,
        visitor: visitor.id,
        reportSchedule: reportSchedule.id,
      };
    });

    Object.assign(ids, {
      branchId: a.northBranch,
      yearId: year.body.id,
      termId: term.body.id,
      holidayId: holiday.body.id,
      roomId: room.body.id,
      scheduleId: schedule.body.id,
      guardianId: profile.body.guardians[0].id,
      siblingId: sibling.body.id,
      staffId: staff.body.id,
      documentId: doc.body.id,
      jobId: job.body.id,
      enquiryId: enquiry.body.id,
      templateId: bonafide.id,
      certificateId: cert.body.id,
      purposeId: purposes.body[0].id,
      ticketId: ticket.body.id,
      requestId: exportA.body.id,
      privacyRequestId: privacyA.body.id,
      // Help articles are platform-wide, not tenant records: a slug nobody has.
      articleSlug: 'no-such-article',
      quoteId: quoteA.id,
      invoiceId: 'invoiceId' in accepted ? accepted.invoiceId! : '',
      groupId: a.section8A,
      studentId: a.child,
      roleId: a.roleIds.class_teacher!,
      membershipId: rep.body.membershipId,
      assignmentId: rep.body.assignmentIds[0],
      delegationId: d.body.id,
      slotId: slot.body.id,
      substitutionId: substitution.body.id,
      sessionId: register.body.sessionId,
      changeId: daily.body.changeId,
      notificationId: notification.id,
      schemeId: scheme.body.id,
      cardTemplateId: cardTemplate.body.id,
      assessmentId: assessment.body.id,
      componentId: paper.body.id,
      resultSetId: resultSet.body.id,
      questionId: question.body.id,
      testId: onlineTest.body.id,
      feeHeadId: head.body.id,
      feeStructureId: structure.body.id,
      concessionTypeId: concessionType.body.id,
      concessionId: concession.body.id,
      gatewayAccountId: gatewayAccount.body.id,
      paymentId: feePayment.body.paymentId,
      feeInvoiceId: finance.invoice,
      checkoutId: finance.checkout,
      ledgerAccountId: finance.account,
      expenseId: finance.expense,
      payoutId: finance.payout,
      reconciliationRunId: finance.run,
      fileId: comms.file,
      noticeId: comms.notice,
      conversationId: comms.conversation,
      chatMessageId: comms.message,
      eventId: comms.event,
      ptmSlotId: comms.slot,
      homeworkId: comms.homework,
      submissionId: comms.submission,
      materialId: comms.material,
      serviceTaskId: comms.task,
      visitorId: comms.visitor,
      reportScheduleId: comms.reportSchedule,
      liveSessionId: comms.live,
      trackId: comms.track,
      shiftId: comms.shift,
      typeId: comms.leaveType,
      leaveRequestId: comms.leave,
      appraisalId: comms.appraisal,
      runId: comms.run,
      payslipId: comms.payslip,
      deviceId: comms.device,
      keyId: comms.apiKey,
      enrolmentId: comms.enrolment,
      vehicleId: comms.vehicle,
      routeId: comms.route,
      transportAssignmentId: comms.ride,
      tripId: comms.trip,
      hostelId: comms.hostel,
      hostelRoomId: comms.hostelRoom,
      allocationId: comms.allocation,
      hostelVisitorId: comms.hostelVisitor,
      titleId: comms.title,
      copyId: comms.copy,
      loanId: comms.loan,
      itemId: comms.item,
      canteenItemId: comms.canteenItem,
      menuId: comms.menu,
      saleId: comms.canteenSale,
      preorderId: comms.preorder,
      // Reports are a code catalogue, not tenant records: a key nobody has.
      reportKey: 'no-such-report',
    });
    routes = tenantRoutes(world);
  });
  afterAll(async () => world?.close());

  /** Valid bodies, so a request reaches the record lookup instead of failing validation. */
  const bodies: Record<string, () => object> = {
    'post /v1/groups/:groupId/delegations': () => ({
      granteeMembershipId: ids.membershipId,
      permission: 'notices.post',
    }),
    'post /v1/members/:membershipId/assignments': () => ({
      roleId: b.roleIds.class_teacher,
      scope: { type: 'group', groupId: b.section8A },
    }),
    'patch /v1/roles/:roleId': () => ({ name: 'Renamed by another tenant' }),
    'post /v1/billing/quotes/:quoteId/accept': () => ({
      returnUrl: 'http://localhost:3000/billing',
    }),
    'post /v1/billing/invoices/:invoiceId/pay': () => ({
      returnUrl: 'http://localhost:3000/billing',
    }),
    'post /v1/support/tickets/:ticketId/messages': () => ({ body: 'From another tenant' }),
    'post /v1/support/tickets/:ticketId/rate': () => ({ score: 1 }),
    'post /v1/support/kb/articles/:articleSlug/feedback': () => ({ helpful: false }),
    'post /v1/org/data/requests/:requestId/confirm': () => ({ subdomain: 'beta' }),
    'post /v1/privacy/requests/:privacyRequestId/status': () => ({
      status: 'rejected',
      response: 'From another tenant',
    }),
    'post /v1/privacy/requests/:privacyRequestId/erase': () => ({ kept: 'nothing' }),
    'post /v1/students/:studentId/guardians': () => ({ guardianId: ids.guardianId }),
    'post /v1/students/:studentId/siblings': () => ({ siblingId: ids.siblingId }),
    'post /v1/students/:studentId/certificates': () => ({
      templateId: ids.templateId,
      reason: 'x',
    }),
    'post /v1/students/:studentId/consents': () => ({
      purposeId: ids.purposeId,
      status: 'given',
      givenByName: 'X',
      relationship: 'mother',
      method: 'paper',
    }),
    'post /v1/certificates/:certificateId/revoke': () => ({ reason: 'From another tenant' }),
    'post /v1/admissions/:enquiryId/stage': () => ({ stage: 'visit' }),
    'put /v1/bell-schedules/:scheduleId/periods': () => ({ periods: [] }),
    'put /v1/staff/:staffId/subjects': () => ({ subjectIds: [] }),
    'patch /v1/attendance/sessions/:sessionId': () => ({ recordingPending: true }),
    'post /v1/attendance/sessions/:sessionId/recording/link': () => ({
      url: 'https://videos.example.com/b',
    }),
    'post /v1/grading/schemes/:schemeId/versions': () => ({
      rules: {
        basis: 'percentage',
        bands: [{ min: 0, grade: 'A', points: null }],
        passPercent: null,
        aggregate: 'percentage',
        decimals: 2,
      },
    }),
    'post /v1/assessments/:assessmentId/components': () => ({ subjectId: b.maths, maxMarks: 10 }),
    'put /v1/results/sets/:resultSetId/holds/:studentId': () => ({ reason: 'other' }),
    'post /v1/results/sets/:resultSetId/sign': () => ({ kind: 'principal' }),
    'patch /v1/questions/:questionId': () => ({
      groupId: b.section8A,
      subjectId: b.maths,
      text: 'x',
      options: ['a', 'b'],
      correct: [0],
    }),
    'put /v1/fees/structures/:feeStructureId': () => ({ name: 'Renamed by another tenant' }),
    'patch /v1/fees/concession-types/:concessionTypeId': () => ({ archived: true }),
    'post /v1/fees/concessions/:concessionId/decision': () => ({ decision: 'approve' }),
    'post /v1/fees/students/:studentId/payments': () => ({
      amountMinor: 100,
      method: 'cash',
      idempotencyKey: 'ct-beta-cash-1',
    }),
    'post /v1/fees/students/:studentId/invoices': () => ({
      headId: ids.feeHeadId,
      title: 'x',
      amountMinor: 100,
      dueOn: '2026-09-01',
    }),
    'post /v1/fees/payments/:paymentId/refunds': () => ({
      amountMinor: 1,
      method: 'manual',
      reason: 'x',
      idempotencyKey: 'ct-beta-refund-1',
    }),
    'post /v1/fees/invoices/:feeInvoiceId/waive-fine': () => ({ amountMinor: 1, reason: 'x' }),
    'post /v1/fees/invoices/:feeInvoiceId/cancel': () => ({ reason: 'x' }),
    'post /v1/results/sets/:resultSetId/fee-holds': () => ({ action: 'withhold' }),
    'post /v1/finance/expenses/:expenseId/void': () => ({ reason: 'x' }),
    'post /v1/finance/payouts/:payoutId/reject': () => ({ reason: 'x' }),
    'post /v1/staff/:staffId/invite': () => ({
      roleId: b.roleIds.class_teacher,
      scope: { type: 'group', groupId: b.section8A },
    }),
    'post /v1/notices/:noticeId/hide': () => ({ reason: 'From another tenant' }),
    'post /v1/messages/conversations/:conversationId/messages': () => ({
      body: 'From another tenant',
    }),
    'post /v1/messages/conversations/:conversationId/moderate': () => ({
      action: 'close',
      reason: 'From another tenant',
    }),
    'post /v1/messages/chat/:chatMessageId/report': () => ({ reason: 'From another tenant' }),
    'post /v1/messages/chat/:chatMessageId/hide': () => ({ reason: 'From another tenant' }),
    'put /v1/class-feeds/:groupId': () => ({ enabled: false }),
    'post /v1/events/:eventId/ptm-teachers': () => ({ membershipIds: [ids.membershipId] }),
    'post /v1/ptm-slots/:ptmSlotId/book': () => ({ studentId: b.child }),
    'patch /v1/assignments/:homeworkId': () => ({ title: 'Renamed by another tenant' }),
    'post /v1/assignments/:homeworkId/submit': () => ({ body: 'From another tenant' }),
    'post /v1/submissions/:submissionId/grade': () => ({ action: 'return', feedback: 'x' }),
    'post /v1/service-tasks/:serviceTaskId/action': () => ({ action: 'note', note: 'x' }),
    'post /v1/report-schedules/:reportScheduleId/status': () => ({ status: 'paused' }),
    'post /v1/live/sessions/:sessionId/presence': () => ({ event: 'joined' }),
    'post /v1/live/sessions/:sessionId/chat': () => ({ body: 'From another tenant' }),
    'put /v1/hr/shifts/:shiftId': () => ({
      branchId: b.mainBranch,
      name: 'Renamed by another tenant',
      startsAt: '09:00',
      endsAt: '17:00',
    }),
    'put /v1/hr/staff/:staffId/shift': () => ({ shiftId: null }),
    'put /v1/hr/branches/:branchId/geofence': () => ({
      latitude: 0,
      longitude: 0,
      radiusM: 100,
      mode: 'off',
    }),
    'post /v1/hr/staff/:staffId/appraisals': () => ({ period: '2026' }),
    'put /v1/hr/appraisals/:appraisalId': () => ({ period: '2026' }),
    'put /v1/hr/leave/types/:typeId': () => ({
      code: 'CL',
      name: 'Renamed by another tenant',
      paid: true,
      annualDays: 1,
      carryForwardMax: 0,
    }),
    'post /v1/hr/leave/requests/:requestId/reject': () => ({ note: 'From another tenant' }),
    'post /v1/hr/leave/balances/:staffId/adjust': () => ({
      leaveTypeId: ids.typeId,
      days: 1,
      note: 'x',
    }),
    'put /v1/payroll/staff/:staffId/profile': () => ({
      payeeName: 'X',
      payMode: 'bypass',
      statutory: {},
    }),
    'put /v1/devices/:deviceId': () => ({ name: 'Renamed by another tenant' }),
    'put /v1/transport/vehicles/:vehicleId': () => ({
      registrationNo: 'X2',
      kind: 'bus',
      capacity: 9,
    }),
    'put /v1/transport/routes/:routeId': () => ({ branchId: b.mainBranch, name: 'Renamed' }),
    'put /v1/transport/routes/:routeId/stops': () => ({ stops: [] }),
    'post /v1/transport/assignments/:assignmentId/end': () => ({ endsOn: '2099-01-01' }),
    'post /v1/transport/routes/:routeId/bill': () => ({ periodLabel: 'X', dueOn: '2099-01-01' }),
    'post /v1/transport/trips/:tripId/boarding': () => ({ studentId: b.child, event: 'boarded' }),
    'put /v1/hostel/hostels/:hostelId': () => ({ name: 'Renamed', kind: 'mixed' }),
    'post /v1/hostel/hostels/:hostelId/rooms': () => ({ name: '9', beds: 1 }),
    'put /v1/hostel/rooms/:roomId': () => ({ name: '9', feeMinor: 0 }),
    'post /v1/hostel/allocations/:allocationId/end': () => ({ endsOn: '2099-01-01' }),
    'post /v1/hostel/hostels/:hostelId/bill': () => ({ periodLabel: 'X', dueOn: '2099-01-01' }),
    'put /v1/hostel/hostels/:hostelId/roll': () => ({
      date: '2026-01-01',
      session: 'night',
      entries: [{ studentId: b.child, status: 'present' }],
    }),
    'post /v1/hostel/hostels/:hostelId/visitors': () => ({ name: 'X', purpose: 'X' }),
    'put /v1/library/titles/:titleId': () => ({ title: 'Renamed' }),
    'post /v1/library/titles/:titleId/copies': () => ({ accessionNo: 'B1' }),
    'put /v1/library/copies/:copyId': () => ({ withdrawn: true }),
    'post /v1/library/loans/:loanId/fine': () => ({ action: 'settled' }),
    'put /v1/inventory/items/:itemId': () => ({ name: 'Renamed' }),
    'put /v1/canteen/items/:itemId': () => ({
      name: 'Renamed',
      category: 'Meals',
      priceMinor: 1,
      foodType: 'veg',
    }),
    'post /v1/canteen/sales/:saleId/void': () => ({ reason: 'From another tenant' }),
    'post /v1/canteen/sales/:saleId/settle': () => ({ method: 'cash' }),
    'post /v1/inventory/items/:itemId/movements': () => ({ kind: 'return', quantity: 1 }),
    'post /v1/payroll/staff/:staffId/structures': () => ({
      effectiveFrom: '2099-01-01',
      lines: [{ code: 'BASIC', name: 'Basic', kind: 'earning', amountMinor: 100 }],
    }),
  };
  const bodyFor = (r: Route) => {
    const f = bodies[`${r.method} ${r.path}`];
    return f ? f() : {};
  };
  // Live classes reuse the name :sessionId for a live session, not an attendance register.
  // Leave uses :requestId for a leave request, not a data export. Transport's :assignmentId
  // is a rider's assignment, not a role's; the hostel's :roomId and :visitorId are its own,
  // and so is the canteen's :itemId.
  const idFor = (r: Route, p: string) =>
    p === 'sessionId' && r.path.startsWith('/v1/live/')
      ? ids.liveSessionId
      : p === 'requestId' && r.path.startsWith('/v1/hr/leave/')
        ? ids.leaveRequestId
        : p === 'assignmentId' && r.path.startsWith('/v1/transport/')
          ? ids.transportAssignmentId
          : p === 'roomId' && r.path.startsWith('/v1/hostel/')
            ? ids.hostelRoomId
            : p === 'visitorId' && r.path.startsWith('/v1/hostel/')
              ? ids.hostelVisitorId
              : p === 'itemId' && r.path.startsWith('/v1/canteen/')
                ? ids.canteenItemId
                : ids[p];
  const fill = (r: Route) =>
    r.path.replace(/:(\w+)/g, (_, p: string) => idFor(r, p) ?? `unmapped-${p}`);
  const call = (client: ReturnType<typeof api>, r: Route) => {
    const path = fill(r);
    return r.method === 'get' || r.method === 'delete'
      ? client[r.method](path)
      : client[r.method](path, bodyFor(r));
  };

  it('finds the tenant routes, and has a tenant-A record for every route parameter', () => {
    expect(routes.length).toBeGreaterThanOrEqual(15);
    const unmapped = [...new Set(routes.flatMap((r) => r.params))].filter((p) => !ids[p]);
    expect(unmapped, 'add a tenant-A fixture for these route parameters').toEqual([]);
  });

  it("answers 404 when tenant B's owner names tenant A (not a member)", async () => {
    const results = [];
    for (const r of routes) {
      const res = await call(ownerB.as(a.tenantId), r);
      results.push({ route: `${r.method.toUpperCase()} ${r.path}`, status: res.status });
    }
    expect(results.filter((x) => x.status !== 404)).toEqual([]);
  });

  it("answers 404 when tenant B's owner uses tenant A's record ids in their own tenant", async () => {
    const results = [];
    for (const r of routes.filter((x) => x.params.length > 0)) {
      const res = await call(ownerB, r);
      results.push({
        route: `${r.method.toUpperCase()} ${r.path}`,
        status: res.status,
        code: (res.body as { error?: { code?: string } })?.error?.code,
      });
    }
    // A module outside tenant B's own plan (admissions on Growth) is refused before any
    // lookup, the same for every id, so it says nothing about tenant A's records.
    // So is an Enterprise feature B lacks (api_access); the next tests turn it on.
    // Likewise a permission the owner holds nowhere (recordings.upload is a teacher's,
    // granted per group) is refused before the lookup.
    // So are a Class Teacher's remarks and a student's own test-taking routes, and the
    // live-class host's routes (live_classes.host is a teacher's permission).
    const teacherOnly =
      /^(POST \/v1\/live\/sessions\/:sessionId\/(end|attendance|board)$|(POST|DELETE) \/v1\/attendance\/sessions\/:sessionId\/recording|PUT \/v1\/results\/sets\/:resultSetId\/remarks|(POST|GET|PUT) \/v1\/online-tests\/:testId\/(start|attempt|answers|submit))/;
    expect(
      results.filter(
        (x) =>
          x.status !== 404 &&
          !(x.status === 403 && x.code === 'module_not_in_plan') &&
          !(x.status === 403 && x.code === 'feature_not_in_plan') &&
          !(x.status === 403 && x.code === 'forbidden' && teacherOnly.test(x.route)),
      ),
    ).toEqual([]);
  });

  it("with every module, tenant B still finds none of tenant A's Phase 12 and 14 records", async () => {
    // Tenant B's plan leaves transport, hostel, library and inventory out, so above they
    // were refused before any lookup. Here B has every module, so each lookup runs.
    const resolver = world.regions.in.app.get(TenantResolver);
    const before = await world.regions.in.asSystem(b.tenantId, (trx) =>
      trx.selectFrom('app.tenant').select('enabled_modules').executeTakeFirstOrThrow(),
    );
    await world.regions.in.asSystem(b.tenantId, (trx) =>
      trx.updateTable('app.tenant').set({ enabled_modules: null }).execute(),
    );
    resolver.invalidate(b.tenantId);
    try {
      const results = [];
      for (const r of routes.filter(
        (x) =>
          x.params.length > 0 &&
          /^\/v1\/(transport|hostel|library|inventory|devices|canteen)\//.test(x.path),
      )) {
        const res = await call(ownerB, r);
        results.push({ route: `${r.method.toUpperCase()} ${r.path}`, status: res.status });
      }
      expect(results.length).toBeGreaterThanOrEqual(25);
      expect(results.filter((x) => x.status !== 404)).toEqual([]);
    } finally {
      await world.regions.in.asSystem(b.tenantId, (trx) =>
        trx.updateTable('app.tenant').set({ enabled_modules: before.enabled_modules }).execute(),
      );
      resolver.invalidate(b.tenantId);
    }
  });

  it("with the Enterprise features, tenant B still finds none of tenant A's API keys", async () => {
    const resolver = world.regions.in.app.get(TenantResolver);
    const before = await world.regions.in.asSystem(b.tenantId, (trx) =>
      trx.selectFrom('app.tenant').select('features').executeTakeFirstOrThrow(),
    );
    await world.regions.in.asSystem(b.tenantId, (trx) =>
      trx
        .updateTable('app.tenant')
        .set({ features: [...new Set([...(before.features ?? []), 'api_access'])] })
        .execute(),
    );
    resolver.invalidate(b.tenantId);
    try {
      const results = [];
      for (const r of routes.filter(
        (x) => x.params.length > 0 && x.path.startsWith('/v1/api-keys/'),
      )) {
        const res = await call(ownerB, r);
        results.push({ route: `${r.method.toUpperCase()} ${r.path}`, status: res.status });
      }
      expect(results.length).toBeGreaterThanOrEqual(2);
      expect(results.filter((x) => x.status !== 404)).toEqual([]);
      const list = await ownerB.get('/v1/api-keys').expect(200);
      expect(JSON.stringify(list.body)).not.toContain(ids.keyId!);
    } finally {
      await world.regions.in.asSystem(b.tenantId, (trx) =>
        trx.updateTable('app.tenant').set({ features: before.features }).execute(),
      );
      resolver.invalidate(b.tenantId);
    }
  });

  it("never lists tenant A's records in tenant B's lists", async () => {
    const lists = await Promise.all(
      ['/v1/members', '/v1/roles', '/v1/branches', '/v1/audit-log?limit=200'].map((p) =>
        ownerB.get(p).expect(200),
      ),
    );
    const text = JSON.stringify(lists.map((l) => l.body));
    for (const id of [
      a.tenantId,
      a.mainBranch,
      a.northBranch,
      ids.membershipId!,
      ids.roleId!,
      ids.delegationId!,
    ])
      expect(text).not.toContain(id);
  });

  it("refuses tenant A's ids inside request bodies in tenant B", async () => {
    const r = await ownerB
      .post('/v1/members', {
        identifier: 'x@beta.test',
        displayName: 'X',
        assignments: [
          { roleId: a.roleIds.class_teacher, scope: { type: 'group', groupId: b.section8A } },
        ],
      })
      .expect(400);
    expect(r.body.error.code).toBe('invalid_role');
    const s = await ownerB
      .post('/v1/members', {
        identifier: 'y@beta.test',
        displayName: 'Y',
        assignments: [
          { roleId: b.roleIds.class_teacher, scope: { type: 'group', groupId: a.section8A } },
        ],
      })
      .expect(400);
    expect(s.body.error.code).toBe('invalid_scope');
  });

  it('leaves tenant A untouched', async () => {
    const roles = (await ownerA.get('/v1/roles').expect(200)).body as Array<{
      id: string;
      name: string;
    }>;
    expect(roles.find((r) => r.id === ids.roleId)!.name).not.toBe('Renamed by another tenant');
    expect(
      (await ownerA.get(`/v1/groups/${a.section8A}/delegations`).expect(200)).body,
    ).toHaveLength(1);
    expect((await ownerA.get('/v1/audit-log/verify').expect(200)).body.intact).toBe(true);
    // A's open quote and invoice are still A's and untouched.
    await ownerA.get(`/v1/billing/invoices/${ids.invoiceId}`).expect(200);
    const q = await world.control.db.owner
      .selectFrom('platform.quote')
      .select(['tenant_id', 'accepted_at'])
      .where('id', '=', ids.quoteId!)
      .executeTakeFirstOrThrow();
    expect(q).toEqual({ tenant_id: a.tenantId, accepted_at: null });
  });
});

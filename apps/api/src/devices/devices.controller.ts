import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Query } from '@nestjs/common';
import { z } from '@edusaas/config';
import { AttendanceService } from '../attendance/attendance.service';
import { verifyScanCode } from '../attendance/scan-code';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../authz/authorization.service';
import { DeviceAllowed, RequirePermission } from '../authz/decorators';
import { AppError, badRequest, conflict, forbidden, notFound } from '../common/errors';
import { Ctx, requireSession, requireTenant, type RequestContext } from '../common/request-context';
import { optText, text } from '../common/tenant-data';
import { parse, uuid } from '../common/validation';
import { HR, HrService, type StaffRow } from '../hr/hr.service';
import { TenantDb, type TenantTrx } from '../tenancy/tenant-db.service';
import { DeviceAuthService, newDeviceKey } from './device-auth.service';

const MANAGE = 'devices.manage';
const MARK = 'attendance.mark';
/** One batch from a terminal or the bridge CLI. */
const MAX_BATCH = 500;

const punchBody = z.object({
  punches: z
    .array(
      z.object({
        code: z.string().trim().min(1).max(64),
        at: z.iso.datetime({ offset: true }),
        direction: z.enum(['in', 'out', 'unknown']).default('unknown'),
      }),
    )
    .min(1)
    .max(MAX_BATCH),
});

type Punch = z.infer<typeof punchBody>['punches'][number];
type Who = { student: StudentHit } | { staff: StaffRow } | null;
type StudentHit = { id: string; group_id: string; branch_id: string; status: string };
export type PunchOutcome = {
  code: string;
  at: string;
  result: 'applied' | 'duplicate' | 'unknown_code' | 'ignored' | 'rejected';
  reason?: string;
  who?: 'student' | 'staff';
};

const deviceView = (d: {
  id: string;
  branch_id: string;
  name: string;
  kind: string;
  vendor: string | null;
  vehicle_id: string | null;
  key_prefix: string;
  last_seen_at: Date | null;
  revoked_at: Date | null;
  created_at: Date;
}) => ({
  id: d.id,
  branchId: d.branch_id,
  name: d.name,
  kind: d.kind,
  vendor: d.vendor,
  vehicleId: d.vehicle_id,
  // Only the prefix is ever shown again: the key itself exists once, at creation.
  keyPrefix: d.key_prefix,
  lastSeenAt: d.last_seen_at?.toISOString() ?? null,
  revokedAt: d.revoked_at?.toISOString() ?? null,
  createdAt: d.created_at.toISOString(),
});

/**
 * Attendance terminals and GPS trackers (ADR 0014 section 1): registering them and
 * their keys, enrolment codes, and the punch ingest that devices call.
 */
@Controller('v1/devices')
export class DevicesController {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly attendance: AttendanceService,
    private readonly hr: HrService,
    private readonly deviceAuth: DeviceAuthService,
  ) {}

  // ---------------------------------------------------------------- registry

  @Get()
  @RequirePermission(MANAGE)
  async list(@Query() q: Record<string, string>, @Ctx() ctx: RequestContext) {
    const f = parse(z.object({ branchId: uuid.optional() }), q);
    return this.db.run(ctx, async (trx) => {
      let query = trx.selectFrom('app.device').selectAll().orderBy('name');
      if (f.branchId) query = query.where('branch_id', '=', f.branchId);
      const rows = (await query.execute()).filter((d) =>
        this.authz.can(ctx, MANAGE, { branchId: d.branch_id }),
      );
      const counts = rows.length
        ? await trx
            .selectFrom('app.device_punch')
            .select(['device_id', (eb) => eb.fn.countAll<string>().as('n')])
            .where(
              'device_id',
              'in',
              rows.map((r) => r.id),
            )
            .where('result', '=', 'unknown_code')
            .where('received_at', '>', new Date(Date.now() - 7 * 86_400_000))
            .groupBy('device_id')
            .execute()
        : [];
      const unknown = new Map(counts.map((c) => [c.device_id, Number(c.n)]));
      return {
        devices: rows.map((d) => ({ ...deviceView(d), unknownCodes7d: unknown.get(d.id) ?? 0 })),
      };
    });
  }

  /** Registers a device. The key in the answer is shown this once and never again. */
  @Post()
  @RequirePermission(MANAGE)
  async create(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      z
        .object({
          branchId: uuid,
          name: text(80),
          kind: z.enum(['attendance', 'gps']),
          vendor: optText(80),
          vehicleId: uuid.nullish(),
        })
        .refine((d) => !d.vehicleId || d.kind === 'gps', {
          message: 'Only a GPS tracker is fitted to a vehicle',
          path: ['vehicleId'],
        }),
      body,
    );
    this.authz.authorize(ctx, MANAGE, { branchId: b.branchId });
    // A tracker feeds the transport module; refuse it where that module is not in the plan.
    if (b.kind === 'gps') this.authz.checkEntitlement(requireTenant(ctx), 'transport.manage');
    const k = newDeviceKey();
    return this.db.run(ctx, async (trx) => {
      if (b.vehicleId) await this.vehicleIn(trx, b.vehicleId, b.branchId);
      const d = await trx
        .insertInto('app.device')
        .values({
          tenant_id: requireTenant(ctx).tenantId,
          branch_id: b.branchId,
          name: b.name,
          kind: b.kind,
          vendor: b.vendor,
          vehicle_id: b.vehicleId ?? null,
          key_prefix: k.prefix,
          key_hash: k.hash,
          created_by_user_id: requireSession(ctx).userId,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(
        trx,
        ctx,
        'devices.registered',
        { type: 'device', id: d.id },
        { name: d.name, kind: d.kind, keyPrefix: k.prefix },
      );
      return { device: deviceView(d), key: k.key };
    });
  }

  // ---------------------------------------------------------------- enrolment codes

  @Get('enrolments')
  @RequirePermission(MANAGE)
  async enrolments(@Query() q: Record<string, string>, @Ctx() ctx: RequestContext) {
    const f = parse(z.object({ branchId: uuid }), q);
    this.authz.authorize(ctx, MANAGE, { branchId: f.branchId });
    return this.db.run(ctx, async (trx) => {
      const rows = await trx
        .selectFrom('app.device_enrolment as e')
        .leftJoin('app.student as s', 's.id', 'e.student_id')
        .leftJoin('app.staff as st', 'st.id', 'e.staff_id')
        .select([
          'e.id',
          'e.code',
          'e.student_id',
          'e.staff_id',
          's.full_name as student_name',
          'st.full_name as staff_name',
        ])
        .where('e.branch_id', '=', f.branchId)
        .orderBy('e.code')
        .execute();
      return {
        enrolments: rows.map((r) => ({
          id: r.id,
          code: r.code,
          studentId: r.student_id,
          staffId: r.staff_id,
          name: r.student_name ?? r.staff_name ?? '',
        })),
      };
    });
  }

  /** Maps a card or fingerprint number at a branch to a student or a staff member. */
  @Put('enrolments')
  @RequirePermission(MANAGE)
  async enrol(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      z
        .object({
          branchId: uuid,
          code: z.string().trim().min(1).max(64),
          studentId: uuid.nullish(),
          staffId: uuid.nullish(),
        })
        .refine((e) => !!e.studentId !== !!e.staffId, {
          message: 'Give a student or a staff member',
          path: ['studentId'],
        }),
      body,
    );
    this.authz.authorize(ctx, MANAGE, { branchId: b.branchId });
    return this.db.run(ctx, async (trx) => {
      const person = b.studentId
        ? await trx
            .selectFrom('app.student')
            .select(['id', 'branch_id'])
            .where('id', '=', b.studentId)
            .executeTakeFirst()
        : await trx
            .selectFrom('app.staff')
            .select(['id', 'branch_id'])
            .where('id', '=', b.staffId!)
            .executeTakeFirst();
      if (!person) throw notFound(b.studentId ? 'Student' : 'Staff member');
      if (person.branch_id !== b.branchId)
        throw badRequest('other_branch', 'That person belongs to another branch');
      const row = await trx
        .insertInto('app.device_enrolment')
        .values({
          tenant_id: requireTenant(ctx).tenantId,
          branch_id: b.branchId,
          code: b.code,
          student_id: b.studentId ?? null,
          staff_id: b.staffId ?? null,
        })
        .onConflict((oc) =>
          oc.columns(['tenant_id', 'branch_id', 'code']).doUpdateSet({
            student_id: b.studentId ?? null,
            staff_id: b.staffId ?? null,
          }),
        )
        .returning(['id'])
        .executeTakeFirstOrThrow();
      await this.audit.record(
        trx,
        ctx,
        'devices.enrolled',
        { type: 'device_enrolment', id: row.id },
        { code: b.code, studentId: b.studentId ?? null, staffId: b.staffId ?? null },
      );
      return { id: row.id };
    });
  }

  @Delete('enrolments/:enrolmentId')
  @RequirePermission(MANAGE)
  @HttpCode(204)
  async unenrol(@Param('enrolmentId') id: string, @Ctx() ctx: RequestContext) {
    const enrolmentId = parse(uuid, id);
    await this.db.run(ctx, async (trx) => {
      const e = await trx
        .selectFrom('app.device_enrolment')
        .select(['id', 'branch_id', 'code'])
        .where('id', '=', enrolmentId)
        .executeTakeFirst();
      if (!e || !this.authz.can(ctx, MANAGE, { branchId: e.branch_id })) throw notFound();
      await trx.deleteFrom('app.device_enrolment').where('id', '=', enrolmentId).execute();
      await this.audit.record(
        trx,
        ctx,
        'devices.unenrolled',
        { type: 'device_enrolment', id: enrolmentId },
        { code: e.code },
      );
    });
  }

  @Put(':deviceId')
  @RequirePermission(MANAGE)
  async update(@Param('deviceId') id: string, @Body() body: unknown, @Ctx() ctx: RequestContext) {
    const deviceId = parse(uuid, id);
    const b = parse(
      z.object({ name: text(80), vendor: optText(80), vehicleId: uuid.nullish() }),
      body,
    );
    return this.db.run(ctx, async (trx) => {
      const d = await this.device(ctx, trx, deviceId);
      if (b.vehicleId && d.kind !== 'gps')
        throw badRequest('not_gps', 'Only a GPS tracker is fitted to a vehicle');
      if (b.vehicleId) await this.vehicleIn(trx, b.vehicleId, d.branch_id);
      const row = await trx
        .updateTable('app.device')
        .set({ name: b.name, vendor: b.vendor, vehicle_id: b.vehicleId ?? null })
        .where('id', '=', deviceId)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, 'devices.updated', { type: 'device', id: deviceId }, b);
      return { device: deviceView(row) };
    });
  }

  /** A new key; the old one stops working at once. */
  @Post(':deviceId/rotate')
  @RequirePermission(MANAGE)
  @HttpCode(200)
  async rotate(@Param('deviceId') id: string, @Ctx() ctx: RequestContext) {
    const deviceId = parse(uuid, id);
    const k = newDeviceKey();
    const out = await this.db.run(ctx, async (trx) => {
      const d = await this.device(ctx, trx, deviceId);
      if (d.revoked_at) throw conflict('revoked', 'This device is revoked');
      const row = await trx
        .updateTable('app.device')
        .set({ key_prefix: k.prefix, key_hash: k.hash })
        .where('id', '=', deviceId)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(
        trx,
        ctx,
        'devices.key_rotated',
        { type: 'device', id: deviceId },
        { keyPrefix: k.prefix },
      );
      return { device: deviceView(row), key: k.key };
    });
    this.deviceAuth.forget(deviceId);
    return out;
  }

  @Post(':deviceId/revoke')
  @RequirePermission(MANAGE)
  @HttpCode(200)
  async revoke(@Param('deviceId') id: string, @Ctx() ctx: RequestContext) {
    const deviceId = parse(uuid, id);
    const out = await this.db.run(ctx, async (trx) => {
      const d = await this.device(ctx, trx, deviceId);
      if (d.revoked_at) return { device: deviceView(d) };
      const row = await trx
        .updateTable('app.device')
        .set({ revoked_at: new Date() })
        .where('id', '=', deviceId)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, 'devices.revoked', { type: 'device', id: deviceId }, {});
      return { device: deviceView(row) };
    });
    this.deviceAuth.forget(deviceId);
    return out;
  }

  /** Recent punches, newest first; unknown codes first if asked. */
  @Get(':deviceId/punches')
  @RequirePermission(MANAGE)
  async punches(
    @Param('deviceId') id: string,
    @Query() q: Record<string, string>,
    @Ctx() ctx: RequestContext,
  ) {
    const deviceId = parse(uuid, id);
    const f = parse(z.object({ result: z.enum(['unknown_code']).optional() }), q);
    return this.db.run(ctx, async (trx) => {
      await this.device(ctx, trx, deviceId);
      let query = trx
        .selectFrom('app.device_punch as p')
        .leftJoin('app.student as s', 's.id', 'p.student_id')
        .leftJoin('app.staff as st', 'st.id', 'p.staff_id')
        .select([
          'p.id',
          'p.code',
          'p.punched_at',
          'p.direction',
          'p.received_at',
          'p.result',
          'p.reason',
          's.full_name as student_name',
          'st.full_name as staff_name',
        ])
        .where('p.device_id', '=', deviceId);
      if (f.result) query = query.where('p.result', '=', f.result);
      const rows = await query.orderBy('p.received_at', 'desc').limit(200).execute();
      return {
        punches: rows.map((r) => ({
          id: r.id,
          code: r.code,
          punchedAt: r.punched_at.toISOString(),
          direction: r.direction,
          receivedAt: r.received_at.toISOString(),
          result: r.result,
          reason: r.reason,
          name: r.student_name ?? r.staff_name ?? null,
        })),
      };
    });
  }

  // ---------------------------------------------------------------- ingest

  /**
   * Punches from an attendance terminal (or the bridge in front of it). Each code
   * resolves to a student or a staff member at the device's branch. A student's
   * punch goes through AttendanceService.save, as the register and the scanner do,
   * and a staff member's through the same day rules as the app's check-in. Replays
   * of a punch already received answer "duplicate" and change nothing.
   */
  @Post('punches')
  @DeviceAllowed()
  @RequirePermission(MARK)
  @HttpCode(200)
  async ingest(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const device = requireSession(ctx).device;
    if (!device) throw new AppError(403, 'device_only', 'Only a registered device posts punches');
    if (device.kind !== 'attendance')
      throw new AppError(403, 'wrong_device', 'This device is not an attendance terminal');
    const b = parse(punchBody, body);
    const keyOf = (p: { code: string; at: Date }) => `${p.code}|${p.at.getTime()}`;
    const batch = new Map<string, Punch & { when: Date }>();
    for (const p of b.punches) {
      const when = new Date(p.at);
      batch.set(keyOf({ code: p.code, at: when }), { ...p, when });
    }
    const outcomes = new Map<string, PunchOutcome>();
    const out = (p: Punch & { when: Date }, o: Omit<PunchOutcome, 'code' | 'at'>) =>
      outcomes.set(keyOf({ code: p.code, at: p.when }), {
        code: p.code,
        at: p.when.toISOString(),
        ...o,
      });
    const students: { p: Punch & { when: Date }; s: StudentHit }[] = [];
    const resolved = new Map<string, { studentId?: string; staffId?: string }>();

    // 1. Replays, codes, and staff days (same transaction as the punch rows' lookups).
    await this.db.run(ctx, async (trx) => {
      const seen = await trx
        .selectFrom('app.device_punch')
        .select(['code', 'punched_at'])
        .where('device_id', '=', device.id)
        .where(
          'punched_at',
          'in',
          [...batch.values()].map((p) => p.when),
        )
        .execute();
      const dup = new Set(seen.map((r) => keyOf({ code: r.code, at: r.punched_at })));
      const scanSecret = (
        await trx
          .selectFrom('app.tenant')
          .select('scan_secret')
          .where('tenant_id', '=', requireTenant(ctx).tenantId)
          .executeTakeFirstOrThrow()
      ).scan_secret;
      const cache = new Map<string, Who>();
      for (const [k, p] of batch) {
        if (dup.has(k)) {
          out(p, { result: 'duplicate' });
          continue;
        }
        let who = cache.get(p.code);
        if (who === undefined) {
          who = await this.resolveCode(trx, device.branchId, p.code, scanSecret);
          cache.set(p.code, who);
        }
        if (!who) {
          out(p, { result: 'unknown_code' });
          continue;
        }
        if ('student' in who) {
          resolved.set(k, { studentId: who.student.id });
          if (who.student.status !== 'active') {
            out(p, { result: 'ignored', reason: 'student_inactive', who: 'student' });
            continue;
          }
          students.push({ p, s: who.student });
          continue;
        }
        resolved.set(k, { staffId: who.staff.id });
        if (!this.authz.can(ctx, HR.MARK, this.hr.target(who.staff)) || !this.hrEntitled(ctx)) {
          out(p, { result: 'rejected', reason: 'not_allowed', who: 'staff' });
          continue;
        }
        const r = await this.hr.applyDevicePunch(ctx, trx, who.staff, p.when);
        out(
          p,
          r.result === 'applied'
            ? { result: 'applied', who: 'staff' }
            : { result: 'ignored', reason: r.reason, who: 'staff' },
        );
      }
    });

    // 2. Students: one save per register (group and local day), through the attendance service.
    const registers = new Map<string, { groupId: string; date: string; items: typeof students }>();
    for (const it of students) {
      const date = this.hr.localNow(ctx, it.p.when).date;
      const k = `${it.s.group_id}|${date}`;
      const r = registers.get(k) ?? { groupId: it.s.group_id, date, items: [] };
      r.items.push(it);
      registers.set(k, r);
    }
    for (const r of registers.values()) {
      const ids = [...new Set(r.items.map((i) => i.s.id))];
      try {
        await this.attendance.save(ctx, {
          kind: 'daily',
          groupId: r.groupId,
          date: r.date,
          source: 'device',
          records: ids.map((studentId) => ({ studentId, status: 'present' })),
        });
        for (const i of r.items) out(i.p, { result: 'applied', who: 'student' });
      } catch (e) {
        const reason =
          e instanceof AppError
            ? e.code === 'reason_required'
              ? 'register_locked'
              : e.code
            : 'error';
        if (!(e instanceof AppError)) throw e;
        for (const i of r.items) out(i.p, { result: 'rejected', reason, who: 'student' });
      }
    }

    // 3. Keep every new punch with its outcome; a concurrent replay of the same row is a no-op.
    const fresh = [...batch.entries()].filter(([k]) => outcomes.get(k)?.result !== 'duplicate');
    const counts: Record<string, number> = {};
    for (const o of outcomes.values()) counts[o.result] = (counts[o.result] ?? 0) + 1;
    await this.db.run(ctx, async (trx) => {
      if (fresh.length)
        await trx
          .insertInto('app.device_punch')
          .values(
            fresh.map(([k, p]) => {
              const o = outcomes.get(k)!;
              const who = resolved.get(k);
              return {
                tenant_id: requireTenant(ctx).tenantId,
                device_id: device.id,
                code: p.code,
                punched_at: p.when,
                direction: p.direction,
                result: o.result as 'applied' | 'unknown_code' | 'ignored' | 'rejected',
                reason: o.reason ?? null,
                student_id: who?.studentId ?? null,
                staff_id: who?.staffId ?? null,
              };
            }),
          )
          .onConflict((oc) =>
            oc.columns(['tenant_id', 'device_id', 'code', 'punched_at']).doNothing(),
          )
          .execute();
      await this.audit.record(
        trx,
        ctx,
        'devices.punches_received',
        { type: 'device', id: device.id },
        { received: batch.size, ...counts },
      );
    });
    return { received: batch.size, counts, results: [...outcomes.values()] };
  }

  // ---------------------------------------------------------------- helpers

  private hrEntitled(ctx: RequestContext) {
    try {
      this.authz.checkEntitlement(requireTenant(ctx), HR.MARK);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * A code is, in order: an enrolment at the branch, a student ID card's signed code
   * or admission number, or a staff employee number.
   */
  private async resolveCode(
    trx: TenantTrx,
    branchId: string,
    code: string,
    scanSecret: Buffer,
  ): Promise<Who> {
    const e = await trx
      .selectFrom('app.device_enrolment')
      .select(['student_id', 'staff_id'])
      .where('branch_id', '=', branchId)
      .where('code', '=', code)
      .executeTakeFirst();
    const studentId = e?.student_id ?? (e ? null : verifyScanCode(scanSecret, code));
    const student = studentId
      ? await trx
          .selectFrom('app.student')
          .select(['id', 'group_id', 'branch_id', 'status'])
          .where('id', '=', studentId)
          .executeTakeFirst()
      : !e
        ? await trx
            .selectFrom('app.student')
            .select(['id', 'group_id', 'branch_id', 'status'])
            .where('branch_id', '=', branchId)
            .where((eb) => eb(eb.fn('lower', ['admission_no']), '=', code.toLowerCase()))
            .executeTakeFirst()
        : undefined;
    if (student) return student.branch_id === branchId ? { student } : null;
    const staffQuery = this.hr.staffQuery(trx);
    const staff = (await (
      e?.staff_id
        ? staffQuery.where('st.id', '=', e.staff_id)
        : e
          ? null
          : staffQuery
              .where('st.branch_id', '=', branchId)
              .where((eb) => eb(eb.fn('lower', ['st.employee_no']), '=', code.toLowerCase()))
    )?.executeTakeFirst()) as StaffRow | undefined;
    return staff && staff.branch_id === branchId ? { staff } : null;
  }

  private async device(ctx: RequestContext, trx: TenantTrx, id: string) {
    const d = await trx
      .selectFrom('app.device')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    if (!d) throw notFound('Device');
    if (!this.authz.can(ctx, MANAGE, { branchId: d.branch_id })) throw forbidden();
    return d;
  }

  private async vehicleIn(trx: TenantTrx, vehicleId: string, branchId: string) {
    const v = await trx
      .selectFrom('app.vehicle')
      .select(['id', 'branch_id'])
      .where('id', '=', vehicleId)
      .executeTakeFirst();
    if (!v) throw notFound('Vehicle');
    if (v.branch_id !== branchId)
      throw badRequest('other_branch', 'The vehicle belongs to another branch');
  }
}

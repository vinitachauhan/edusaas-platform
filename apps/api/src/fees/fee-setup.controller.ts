import { randomBytes } from 'node:crypto';
import { Body, Controller, Get, Inject, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { z } from '@edusaas/config';
import { encryptSecret } from '@edusaas/identity';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../authz/authorization.service';
import { RequirePermission } from '../authz/decorators';
import { AppError, badRequest, conflict, forbidden, notFound } from '../common/errors';
import { Ctx, requireTenant, type RequestContext } from '../common/request-context';
import { isoDate, text } from '../common/tenant-data';
import { parse, uuid } from '../common/validation';
import { API_ENV, type ApiEnv } from '../env';
import { FeatureFlags } from '../flags/feature-flags.service';
import type { GroupTree } from '../org/group-tree';
import { PeopleService } from '../people/people.service';
import { TenantDb, type TenantTrx } from '../tenancy/tenant-db.service';
import { branchTarget, groupTarget, minor, tenantOf } from './fee-common';
import { FeesService, n, P, PLATFORM_FLAG } from './fees.service';
import { publicApiUrl, simulatedAllowed } from './simulated-gateway';

const fineFields = z
  .object({
    kind: z.enum(['flat', 'per_day']),
    amountMinor: minor,
    graceDays: z.number().int().min(0).max(365).default(0),
    capMinor: minor.nullable().optional(),
  })
  .nullable();

const structureFields = z.object({
  name: text(120),
  fine: fineFields.optional(),
  instalments: z
    .array(
      z.object({
        name: text(80),
        dueOn: isoDate,
        lines: z
          .array(z.object({ headId: uuid, amountMinor: minor }))
          .min(1)
          .max(40),
      }),
    )
    .min(1)
    .max(24),
});

const settingsFields = z.object({
  receiptPrefix: z
    .string()
    .trim()
    .regex(/^[A-Z0-9]{1,8}$/, 'Use 1-8 capital letters or digits'),
  fyStartMonth: z.number().int().min(1).max(12),
  remindersEnabled: z.boolean(),
  reminderOffsets: z.array(z.number().int().min(-60).max(120)).max(6),
  reminderChannels: z
    .array(z.enum(['in_app', 'sms', 'email']))
    .min(1)
    .max(4),
});

/**
 * Fee setup (ADR 0010 §1–2, §6): heads, structures with instalments and a fine rule,
 * applying them to classes, concession types and approvals, settings and the
 * organisation's gateway accounts. Gateway secrets are encrypted at rest and never
 * returned.
 */
@Controller('v1/fees')
export class FeeSetupController {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly people: PeopleService,
    private readonly fees: FeesService,
    private readonly flags: FeatureFlags,
    @Inject(API_ENV) private readonly env: ApiEnv,
  ) {}

  private async year(trx: TenantTrx, id?: string) {
    let q = trx.selectFrom('app.academic_year').selectAll();
    q = id ? q.where('id', '=', id) : q.where('is_current', '=', true);
    const y = await q.executeTakeFirst();
    if (!y)
      throw id
        ? notFound('Academic year')
        : conflict('no_current_year', 'Set up the current academic year first');
    return y;
  }

  // ---------------------------------------------------------------- settings

  @Get('settings')
  @RequirePermission(P.VIEW)
  async getSettings(@Ctx() ctx: RequestContext) {
    return this.db.run(ctx, async (trx) => {
      const s = await this.fees.settings(trx);
      return {
        ...s,
        fyStartMonth: this.fees.fyStart(s.fyStartMonth, requireTenant(ctx).country),
        platformMode: await this.flags.isOn(requireTenant(ctx).tenantId, PLATFORM_FLAG),
        simulatedGateway: simulatedAllowed(this.env),
      };
    });
  }

  @Put('settings')
  @RequirePermission(P.STRUCTURE)
  async putSettings(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(settingsFields, body);
    if (!this.authz.can(ctx, P.STRUCTURE, branchTarget(null))) throw forbidden();
    return this.db.run(ctx, async (trx) => {
      const values = {
        receipt_prefix: b.receiptPrefix,
        fy_start_month: b.fyStartMonth,
        reminders_enabled: b.remindersEnabled,
        reminder_offsets: [...new Set(b.reminderOffsets)].sort((x, y) => x - y),
        reminder_channels: [...new Set(b.reminderChannels)],
        updated_at: new Date(),
      };
      await trx
        .insertInto('app.fee_setting')
        .values({ tenant_id: requireTenant(ctx).tenantId, ...values })
        .onConflict((oc) => oc.column('tenant_id').doUpdateSet(values))
        .execute();
      await this.audit.record(
        trx,
        ctx,
        'fees.settings_changed',
        { type: 'fee_setting', id: requireTenant(ctx).tenantId },
        b,
      );
      return this.fees.settings(trx);
    });
  }

  // ---------------------------------------------------------------- heads

  @Get('heads')
  @RequirePermission(P.VIEW)
  async heads(@Ctx() ctx: RequestContext) {
    return this.db.run(ctx, async (trx) => {
      const rows = await trx.selectFrom('app.fee_head').selectAll().orderBy('name').execute();
      return {
        heads: rows.map((h) => ({ id: h.id, name: h.name, archived: !!h.archived_at })),
        canManage: this.authz.holdsAnywhere(ctx, P.STRUCTURE),
      };
    });
  }

  @Post('heads')
  @RequirePermission(P.STRUCTURE)
  async addHead(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(z.object({ name: text(80) }), body);
    return this.db.run(ctx, async (trx) => {
      const dup = await trx
        .selectFrom('app.fee_head')
        .select('id')
        .where(({ fn, eb }) => eb(fn('lower', ['name']), '=', b.name.toLowerCase()))
        .executeTakeFirst();
      if (dup) throw conflict('head_exists', 'A fee head with this name exists');
      const h = await trx
        .insertInto('app.fee_head')
        .values({ tenant_id: requireTenant(ctx).tenantId, name: b.name })
        .returning(['id', 'name'])
        .executeTakeFirstOrThrow();
      await this.audit.record(
        trx,
        ctx,
        'fees.head_created',
        { type: 'fee_head', id: h.id },
        { name: b.name },
      );
      return { id: h.id, name: h.name, archived: false };
    });
  }

  @Patch('heads/:feeHeadId')
  @RequirePermission(P.STRUCTURE)
  async editHead(
    @Param('feeHeadId') id: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const headId = parse(uuid, id);
    const b = parse(
      z.object({ name: text(80).optional(), archived: z.boolean().optional() }),
      body,
    );
    return this.db.run(ctx, async (trx) => {
      const changes = {
        ...(b.name ? { name: b.name } : {}),
        ...(b.archived !== undefined ? { archived_at: b.archived ? new Date() : null } : {}),
      };
      const h = Object.keys(changes).length
        ? await trx
            .updateTable('app.fee_head')
            .set(changes)
            .where('id', '=', headId)
            .returningAll()
            .executeTakeFirst()
        : await trx
            .selectFrom('app.fee_head')
            .selectAll()
            .where('id', '=', headId)
            .executeTakeFirst();
      if (!h) throw notFound('Fee head');
      await this.audit.record(trx, ctx, 'fees.head_changed', { type: 'fee_head', id: h.id }, b);
      return { id: h.id, name: h.name, archived: !!h.archived_at };
    });
  }

  // ---------------------------------------------------------------- structures

  private async structureDetail(trx: TenantTrx, tree: GroupTree, id: string) {
    const s = await trx
      .selectFrom('app.fee_structure')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    if (!s) throw notFound('Fee structure');
    const instalments = await trx
      .selectFrom('app.fee_instalment')
      .selectAll()
      .where('structure_id', '=', id)
      .orderBy('position')
      .execute();
    const lines = await trx
      .selectFrom('app.fee_structure_line as l')
      .innerJoin('app.fee_head as h', 'h.id', 'l.head_id')
      .select(['l.instalment_id', 'l.head_id', 'h.name', 'l.amount_minor'])
      .where('l.structure_id', '=', id)
      .orderBy('h.name')
      .execute();
    const invoiced = await trx
      .selectFrom('app.fee_invoice')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('structure_id', '=', id)
      .where('status', '<>', 'cancelled')
      .executeTakeFirstOrThrow();
    return {
      id: s.id,
      name: s.name,
      groupId: s.group_id,
      groupName: tree.displayName(s.group_id),
      academicYearId: s.academic_year_id,
      status: s.status,
      appliedAt: s.applied_at,
      invoices: Number(invoiced.n),
      fine: s.fine_kind
        ? {
            kind: s.fine_kind,
            amountMinor: n(s.fine_amount_minor),
            graceDays: s.fine_grace_days,
            capMinor: s.fine_cap_minor === null ? null : n(s.fine_cap_minor),
          }
        : null,
      instalments: instalments.map((i) => {
        const ls = lines.filter((l) => l.instalment_id === i.id);
        return {
          id: i.id,
          name: i.name,
          dueOn: i.due_on,
          totalMinor: ls.reduce((t, l) => t + n(l.amount_minor), 0),
          lines: ls.map((l) => ({
            headId: l.head_id,
            headName: l.name,
            amountMinor: n(l.amount_minor),
          })),
        };
      }),
    };
  }

  private async checkHeads(trx: TenantTrx, b: z.infer<typeof structureFields>) {
    const ids = [...new Set(b.instalments.flatMap((i) => i.lines.map((l) => l.headId)))];
    const found = await trx
      .selectFrom('app.fee_head')
      .select('id')
      .where('id', 'in', ids)
      .where('archived_at', 'is', null)
      .execute();
    if (found.length !== ids.length)
      throw badRequest('unknown_head', 'A fee head does not exist or is archived');
    for (const i of b.instalments)
      if (new Set(i.lines.map((l) => l.headId)).size !== i.lines.length)
        throw badRequest('duplicate_head', `A fee head appears twice in ${i.name}`);
  }

  private async writeParts(
    trx: TenantTrx,
    tenantId: string,
    structureId: string,
    b: z.infer<typeof structureFields>,
  ) {
    await trx
      .deleteFrom('app.fee_structure_line')
      .where('structure_id', '=', structureId)
      .execute();
    await trx.deleteFrom('app.fee_instalment').where('structure_id', '=', structureId).execute();
    const inst = await trx
      .insertInto('app.fee_instalment')
      .values(
        b.instalments.map((i, k) => ({
          tenant_id: tenantId,
          structure_id: structureId,
          name: i.name,
          due_on: i.dueOn,
          position: k,
        })),
      )
      .returning(['id', 'position'])
      .execute();
    const byPos = new Map(inst.map((i) => [i.position, i.id]));
    await trx
      .insertInto('app.fee_structure_line')
      .values(
        b.instalments.flatMap((i, k) =>
          i.lines.map((l) => ({
            tenant_id: tenantId,
            structure_id: structureId,
            instalment_id: byPos.get(k)!,
            head_id: l.headId,
            amount_minor: l.amountMinor,
          })),
        ),
      )
      .execute();
  }

  private fineValues(fine: z.infer<typeof fineFields> | undefined) {
    return fine
      ? {
          fine_kind: fine.kind,
          fine_amount_minor: fine.amountMinor,
          fine_grace_days: fine.graceDays,
          fine_cap_minor: fine.capMinor ?? null,
        }
      : { fine_kind: null, fine_amount_minor: null, fine_grace_days: 0, fine_cap_minor: null };
  }

  @Get('structures')
  @RequirePermission(P.VIEW)
  async structures(@Query() q: Record<string, string>, @Ctx() ctx: RequestContext) {
    const f = parse(z.object({ academicYearId: uuid.optional() }), q);
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const year = await this.year(trx, f.academicYearId);
      const rows = await trx
        .selectFrom('app.fee_structure as s')
        .selectAll('s')
        .select((eb) =>
          eb
            .selectFrom('app.fee_structure_line as l')
            .select((e) => e.fn.coalesce(e.fn.sum<string>('l.amount_minor'), e.val('0')).as('t'))
            .whereRef('l.structure_id', '=', 's.id')
            .as('total_minor'),
        )
        .where('s.academic_year_id', '=', year.id)
        .orderBy('s.name')
        .execute();
      return {
        academicYear: { id: year.id, name: year.name },
        structures: rows
          .filter((s) => this.authz.can(ctx, P.VIEW, groupTarget(tree, s.group_id)))
          .map((s) => ({
            id: s.id,
            name: s.name,
            groupId: s.group_id,
            groupName: tree.displayName(s.group_id),
            status: s.status,
            appliedAt: s.applied_at,
            totalMinor: n(s.total_minor),
          })),
        canManage: this.authz.holdsAnywhere(ctx, P.STRUCTURE),
      };
    });
  }

  @Post('structures')
  @RequirePermission(P.STRUCTURE)
  async createStructure(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      structureFields.extend({ groupId: uuid, academicYearId: uuid.optional() }),
      body,
    );
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const g = tree.get(b.groupId);
      if (!g) throw notFound('Group');
      this.authz.authorize(ctx, P.STRUCTURE, groupTarget(tree, g.id));
      const year = await this.year(trx, b.academicYearId);
      await this.checkHeads(trx, b);
      const t = tenantOf(ctx);
      const s = await trx
        .insertInto('app.fee_structure')
        .values({
          tenant_id: t.tenantId,
          branch_id: g.branch_id,
          academic_year_id: year.id,
          group_id: g.id,
          name: b.name,
          ...this.fineValues(b.fine),
          created_by_user_id: t.userId,
          updated_at: new Date(),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.writeParts(trx, t.tenantId, s.id, b);
      await this.audit.record(
        trx,
        ctx,
        'fees.structure_created',
        { type: 'fee_structure', id: s.id },
        { name: b.name, groupId: g.id },
      );
      return this.structureDetail(trx, tree, s.id);
    });
  }

  @Get('structures/:feeStructureId')
  @RequirePermission(P.VIEW)
  async getStructure(@Param('feeStructureId') id: string, @Ctx() ctx: RequestContext) {
    const sid = parse(uuid, id);
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const d = await this.structureDetail(trx, tree, sid);
      this.authz.authorize(ctx, P.VIEW, groupTarget(tree, d.groupId));
      return { ...d, canManage: this.authz.can(ctx, P.STRUCTURE, groupTarget(tree, d.groupId)) };
    });
  }

  /** Name and fine rule change any time; instalments and amounts only before invoices exist. */
  @Put('structures/:feeStructureId')
  @RequirePermission(P.STRUCTURE)
  async editStructure(
    @Param('feeStructureId') id: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const sid = parse(uuid, id);
    const b = parse(structureFields.partial({ instalments: true }), body);
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const s = await trx
        .selectFrom('app.fee_structure')
        .selectAll()
        .where('id', '=', sid)
        .forUpdate()
        .executeTakeFirst();
      if (!s) throw notFound('Fee structure');
      this.authz.authorize(ctx, P.STRUCTURE, groupTarget(tree, s.group_id));
      if (b.instalments) {
        const inv = await trx
          .selectFrom('app.fee_invoice')
          .select('id')
          .where('structure_id', '=', sid)
          .limit(1)
          .executeTakeFirst();
        if (inv)
          throw conflict(
            'structure_invoiced',
            'Invoices exist for this structure; its amounts are fixed',
          );
        await this.checkHeads(trx, b as z.infer<typeof structureFields>);
        await this.writeParts(trx, s.tenant_id, sid, b as z.infer<typeof structureFields>);
      }
      await trx
        .updateTable('app.fee_structure')
        .set({
          name: b.name,
          ...(b.fine !== undefined ? this.fineValues(b.fine) : {}),
          updated_at: new Date(),
        })
        .where('id', '=', sid)
        .execute();
      await this.audit.record(
        trx,
        ctx,
        'fees.structure_changed',
        { type: 'fee_structure', id: sid },
        { name: b.name, fine: b.fine, amounts: !!b.instalments },
      );
      return this.structureDetail(trx, tree, sid);
    });
  }

  /** Invoices every active student in the class and its sections (idempotent). */
  @Post('structures/:feeStructureId/apply')
  @RequirePermission(P.STRUCTURE)
  async apply(
    @Param('feeStructureId') id: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const sid = parse(uuid, id);
    const b = parse(z.object({ studentIds: z.array(uuid).max(5000).optional() }), body ?? {});
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const s = await trx
        .selectFrom('app.fee_structure')
        .selectAll()
        .where('id', '=', sid)
        .forUpdate()
        .executeTakeFirst();
      if (!s) throw notFound('Fee structure');
      this.authz.authorize(ctx, P.STRUCTURE, groupTarget(tree, s.group_id));
      let q = trx
        .selectFrom('app.student')
        .select('id')
        .where('status', '=', 'active')
        .where('group_id', 'in', [s.group_id, ...tree.descendants(s.group_id)]);
      if (b.studentIds?.length) q = q.where('id', 'in', b.studentIds);
      const students = (await q.orderBy('id').execute()).map((r) => r.id);
      const t = tenantOf(ctx);
      const created = await this.fees.applyStructure(
        trx,
        {
          tenantId: t.tenantId,
          currency: t.currency,
          userId: t.userId,
          today: this.fees.today(t.timezone),
        },
        sid,
        students,
      );
      await this.audit.record(
        trx,
        ctx,
        'fees.structure_applied',
        { type: 'fee_structure', id: sid },
        { students: students.length, invoices: created },
      );
      return { students: students.length, invoicesCreated: created };
    });
  }

  // ---------------------------------------------------------------- concessions

  @Get('concession-types')
  @RequirePermission(P.VIEW)
  async concessionTypes(@Ctx() ctx: RequestContext) {
    return this.db.run(ctx, async (trx) => {
      const rows = await trx
        .selectFrom('app.concession_type')
        .selectAll()
        .orderBy('name')
        .execute();
      return {
        types: rows.map((r) => ({
          id: r.id,
          name: r.name,
          kind: r.kind,
          value: Number(r.value),
          headIds: r.head_ids,
          isScholarship: r.is_scholarship,
          archived: !!r.archived_at,
        })),
        canManage: this.authz.holdsAnywhere(ctx, P.STRUCTURE),
      };
    });
  }

  @Post('concession-types')
  @RequirePermission(P.STRUCTURE)
  async addConcessionType(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      z
        .object({
          name: text(80),
          kind: z.enum(['percent', 'fixed']),
          value: z.number().positive(),
          headIds: z.array(uuid).max(40).default([]),
          isScholarship: z.boolean().default(false),
        })
        .refine(
          (v) => (v.kind === 'percent' ? v.value <= 100 : Number.isInteger(v.value)),
          'Percent at most 100; fixed in whole minor units',
        ),
      body,
    );
    return this.db.run(ctx, async (trx) => {
      const t = await trx
        .insertInto('app.concession_type')
        .values({
          tenant_id: requireTenant(ctx).tenantId,
          name: b.name,
          kind: b.kind,
          value: b.value,
          head_ids: b.headIds,
          is_scholarship: b.isScholarship,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.audit.record(
        trx,
        ctx,
        'fees.concession_type_created',
        { type: 'concession_type', id: t.id },
        b,
      );
      return { id: t.id, ...b, archived: false };
    });
  }

  @Patch('concession-types/:concessionTypeId')
  @RequirePermission(P.STRUCTURE)
  async archiveConcessionType(
    @Param('concessionTypeId') id: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const typeId = parse(uuid, id);
    const b = parse(z.object({ archived: z.boolean() }), body);
    return this.db.run(ctx, async (trx) => {
      const r = await trx
        .updateTable('app.concession_type')
        .set({ archived_at: b.archived ? new Date() : null })
        .where('id', '=', typeId)
        .returning('id')
        .executeTakeFirst();
      if (!r) throw notFound('Concession type');
      await this.audit.record(
        trx,
        ctx,
        'fees.concession_type_changed',
        { type: 'concession_type', id: typeId },
        b,
      );
      return { id: typeId, archived: b.archived };
    });
  }

  @Get('concessions')
  @RequirePermission(P.VIEW)
  async concessions(@Query() q: Record<string, string>, @Ctx() ctx: RequestContext) {
    const f = parse(
      z.object({
        status: z.enum(['pending', 'approved', 'rejected', 'revoked']).optional(),
        studentId: uuid.optional(),
        academicYearId: uuid.optional(),
      }),
      q,
    );
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const year = await this.year(trx, f.academicYearId);
      let query = trx
        .selectFrom('app.student_concession as sc')
        .innerJoin('app.concession_type as t', 't.id', 'sc.type_id')
        .innerJoin('app.student as s', 's.id', 'sc.student_id')
        .select([
          'sc.id',
          'sc.student_id',
          'sc.status',
          'sc.reason',
          'sc.requested_by_user_id',
          'sc.decided_at',
          'sc.created_at',
          's.full_name',
          's.group_id',
          't.name as type_name',
          't.kind',
          't.value',
          't.is_scholarship',
        ])
        .where('sc.academic_year_id', '=', year.id);
      if (f.status) query = query.where('sc.status', '=', f.status);
      if (f.studentId) query = query.where('sc.student_id', '=', f.studentId);
      const rows = await query.orderBy('sc.created_at', 'desc').limit(500).execute();
      const userId = tenantOf(ctx).userId;
      return {
        concessions: rows
          .filter((r) =>
            this.authz.can(ctx, P.VIEW, { ...tree.target(r.group_id), studentId: r.student_id }),
          )
          .map((r) => {
            const target = { ...tree.target(r.group_id), studentId: r.student_id };
            return {
              id: r.id,
              studentId: r.student_id,
              studentName: r.full_name,
              groupName: tree.displayName(r.group_id),
              typeName: r.type_name,
              kind: r.kind,
              value: Number(r.value),
              isScholarship: r.is_scholarship,
              status: r.status,
              reason: r.reason,
              createdAt: r.created_at,
              decidedAt: r.decided_at,
              canDecide:
                r.status === 'pending' &&
                r.requested_by_user_id !== userId &&
                this.authz.can(ctx, P.CONCESSION, target),
              canRevoke: r.status === 'approved' && this.authz.can(ctx, P.CONCESSION, target),
            };
          }),
        canPropose:
          this.authz.holdsAnywhere(ctx, P.COLLECT) || this.authz.holdsAnywhere(ctx, P.STRUCTURE),
      };
    });
  }

  /** Proposed by fee staff; someone else with fees.concession.approve decides. */
  @Post('concessions')
  @RequirePermission(P.VIEW)
  async propose(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      z.object({
        studentId: uuid,
        typeId: uuid,
        reason: text(300),
        academicYearId: uuid.optional(),
      }),
      body,
    );
    return this.db.run(ctx, async (trx) => {
      const { target } = await this.people.student(ctx, trx, b.studentId, P.VIEW);
      if (!this.authz.can(ctx, P.COLLECT, target) && !this.authz.can(ctx, P.STRUCTURE, target))
        throw forbidden();
      const year = await this.year(trx, b.academicYearId);
      const type = await trx
        .selectFrom('app.concession_type')
        .select(['id', 'archived_at'])
        .where('id', '=', b.typeId)
        .executeTakeFirst();
      if (!type || type.archived_at) throw notFound('Concession type');
      const t = tenantOf(ctx);
      try {
        const sc = await trx
          .insertInto('app.student_concession')
          .values({
            tenant_id: t.tenantId,
            student_id: b.studentId,
            academic_year_id: year.id,
            type_id: b.typeId,
            reason: b.reason,
            requested_by_user_id: t.userId,
          })
          .returning(['id', 'status'])
          .executeTakeFirstOrThrow();
        await this.audit.record(
          trx,
          ctx,
          'fees.concession_proposed',
          { type: 'student', id: b.studentId },
          { concessionId: sc.id, typeId: b.typeId },
        );
        return { id: sc.id, status: sc.status };
      } catch (e) {
        if ((e as { code?: string }).code === '23505')
          throw conflict(
            'concession_exists',
            'This student already has this concession for the year',
          );
        throw e;
      }
    });
  }

  @Post('concessions/:concessionId/decision')
  @RequirePermission(P.CONCESSION)
  async decide(
    @Param('concessionId') id: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const cid = parse(uuid, id);
    const b = parse(z.object({ decision: z.enum(['approve', 'reject', 'revoke']) }), body);
    return this.db.run(ctx, async (trx) => {
      const sc = await trx
        .selectFrom('app.student_concession')
        .selectAll()
        .where('id', '=', cid)
        .forUpdate()
        .executeTakeFirst();
      if (!sc) throw notFound('Concession');
      await this.people.student(ctx, trx, sc.student_id, P.CONCESSION);
      const t = tenantOf(ctx);
      const next =
        b.decision === 'approve' ? 'approved' : b.decision === 'reject' ? 'rejected' : 'revoked';
      if (b.decision === 'revoke' ? sc.status !== 'approved' : sc.status !== 'pending')
        throw conflict('concession_decided', `This concession is ${sc.status}`);
      if (b.decision !== 'revoke' && sc.requested_by_user_id === t.userId)
        throw new AppError(403, 'same_person', 'Someone other than the proposer must decide');
      await trx
        .updateTable('app.student_concession')
        .set({ status: next, decided_by_user_id: t.userId, decided_at: new Date() })
        .where('id', '=', cid)
        .execute();
      const invoicesChanged =
        next === 'rejected'
          ? 0
          : await this.fees.recomputeConcessions(
              trx,
              t.tenantId,
              sc.student_id,
              sc.academic_year_id,
              t.userId,
              this.fees.today(t.timezone),
              `sc:${cid}:${next}`,
            );
      await this.audit.record(
        trx,
        ctx,
        `fees.concession_${next}`,
        { type: 'student', id: sc.student_id },
        { concessionId: cid, invoicesChanged },
      );
      return { id: cid, status: next, invoicesChanged };
    });
  }

  // ---------------------------------------------------------------- gateway accounts

  private accountView(
    tenantId: string,
    a: {
      id: string;
      provider: string;
      mode: string;
      label: string;
      branch_id: string | null;
      key_id: string | null;
      secret_enc: string | null;
      webhook_secret_enc: string | null;
      connected_account_id: string | null;
      status: string;
      created_at: Date;
    },
  ) {
    return {
      id: a.id,
      provider: a.provider,
      mode: a.mode,
      label: a.label,
      branchId: a.branch_id,
      keyId: a.key_id,
      hasSecret: !!a.secret_enc,
      hasWebhookSecret: !!a.webhook_secret_enc,
      connectedAccountId: a.connected_account_id,
      status: a.status,
      createdAt: a.created_at,
      webhookUrl: `${publicApiUrl(this.env)}/v1/fee-webhooks/${tenantId}/${a.id}`,
    };
  }

  @Get('gateway-accounts')
  @RequirePermission(P.STRUCTURE)
  async accounts(@Ctx() ctx: RequestContext) {
    const tenantId = requireTenant(ctx).tenantId;
    return this.db.run(ctx, async (trx) => {
      const rows = await trx
        .selectFrom('app.gateway_account')
        .selectAll()
        .orderBy('created_at')
        .execute();
      return {
        accounts: rows.map((a) => this.accountView(tenantId, a)),
        platformMode: await this.flags.isOn(tenantId, PLATFORM_FLAG),
        simulatedGateway: simulatedAllowed(this.env),
      };
    });
  }

  @Post('gateway-accounts')
  @RequirePermission(P.STRUCTURE)
  async addAccount(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      z.object({
        provider: z.enum(['razorpay', 'stripe', 'simulated']),
        mode: z.enum(['own', 'platform']).default('own'),
        label: text(80),
        branchId: uuid.nullable().optional(),
        keyId: z.string().trim().max(200).optional(),
        secret: z.string().trim().max(500).optional(),
        webhookSecret: z.string().trim().max(500).optional(),
        connectedAccountId: z.string().trim().max(200).optional(),
      }),
      body,
    );
    const tenantId = requireTenant(ctx).tenantId;
    if (!this.authz.can(ctx, P.STRUCTURE, branchTarget(b.branchId ?? null))) throw forbidden();
    if (b.provider === 'simulated' && !simulatedAllowed(this.env))
      throw badRequest(
        'simulated_unavailable',
        'The simulated gateway is for local and development use only',
      );
    if (b.mode === 'platform') {
      if (!(await this.flags.isOn(tenantId, PLATFORM_FLAG)))
        throw new AppError(
          403,
          'platform_mode_off',
          'Platform collection is not enabled for this organisation',
        );
      if (b.provider !== 'simulated' && !b.connectedAccountId)
        throw badRequest(
          'connected_account_required',
          'Platform mode needs the connected (linked) account id',
        );
    } else if (
      b.provider !== 'simulated' &&
      (!b.secret || !b.webhookSecret || (b.provider === 'razorpay' && !b.keyId))
    )
      throw badRequest(
        'keys_required',
        'Enter the key id, key secret and webhook secret from your gateway dashboard',
      );
    const enc = (v: string | undefined) =>
      v ? encryptSecret(this.env.MFA_ENCRYPTION_KEY, v) : null;
    // The simulated gateway signs with a secret it generates; real ones use the dashboard's.
    const webhookSecret =
      b.provider === 'simulated' ? randomBytes(24).toString('hex') : b.webhookSecret;
    return this.db.run(ctx, async (trx) => {
      const a = await trx
        .insertInto('app.gateway_account')
        .values({
          tenant_id: tenantId,
          branch_id: b.branchId ?? null,
          provider: b.provider,
          mode: b.mode,
          label: b.label,
          key_id: b.keyId || null,
          secret_enc: enc(b.secret),
          webhook_secret_enc: enc(webhookSecret),
          connected_account_id:
            b.connectedAccountId ||
            (b.provider === 'simulated' && b.mode === 'platform'
              ? `sim_acct_${randomBytes(6).toString('hex')}`
              : null),
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(
        trx,
        ctx,
        'fees.gateway_account_added',
        { type: 'gateway_account', id: a.id },
        { provider: b.provider, mode: b.mode, label: b.label },
      );
      return this.accountView(tenantId, a);
    });
  }

  /** Label, status and key rotation; secrets are write-only. */
  @Patch('gateway-accounts/:gatewayAccountId')
  @RequirePermission(P.STRUCTURE)
  async editAccount(
    @Param('gatewayAccountId') id: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const aid = parse(uuid, id);
    const b = parse(
      z.object({
        label: text(80).optional(),
        status: z.enum(['active', 'disabled']).optional(),
        keyId: z.string().trim().max(200).optional(),
        secret: z.string().trim().min(1).max(500).optional(),
        webhookSecret: z.string().trim().min(1).max(500).optional(),
      }),
      body,
    );
    const tenantId = requireTenant(ctx).tenantId;
    const enc = (v: string) => encryptSecret(this.env.MFA_ENCRYPTION_KEY, v);
    return this.db.run(ctx, async (trx) => {
      const cur = await this.fees.account(trx, aid);
      if (!this.authz.can(ctx, P.STRUCTURE, branchTarget(cur.branch_id))) throw forbidden();
      const set = {
        ...(b.label ? { label: b.label } : {}),
        ...(b.status ? { status: b.status } : {}),
        ...(b.keyId !== undefined ? { key_id: b.keyId || null } : {}),
        ...(b.secret ? { secret_enc: enc(b.secret) } : {}),
        ...(b.webhookSecret && cur.provider !== 'simulated'
          ? { webhook_secret_enc: enc(b.webhookSecret) }
          : {}),
      };
      const a = Object.keys(set).length
        ? await trx
            .updateTable('app.gateway_account')
            .set(set)
            .where('id', '=', aid)
            .returningAll()
            .executeTakeFirstOrThrow()
        : await trx
            .selectFrom('app.gateway_account')
            .selectAll()
            .where('id', '=', aid)
            .executeTakeFirstOrThrow();
      await this.audit.record(
        trx,
        ctx,
        'fees.gateway_account_changed',
        { type: 'gateway_account', id: aid },
        {
          label: b.label,
          status: b.status,
          rotated: [b.secret && 'secret', b.webhookSecret && 'webhookSecret'].filter(Boolean),
        },
      );
      return this.accountView(tenantId, a);
    });
  }
}

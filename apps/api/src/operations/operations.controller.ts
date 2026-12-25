import { randomUUID } from 'node:crypto';
import { Body, Controller, Get, HttpCode, Param, Post, Put, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { sql } from 'kysely';
import { z } from '@edusaas/config';
import type { ServiceTaskStatus } from '@edusaas/db';
import type { Target } from '@edusaas/permissions';
import { NO_STUDENT } from '../attendance/attendance.service';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../authz/authorization.service';
import { RequirePermission } from '../authz/decorators';
import { badRequest, conflict, notFound } from '../common/errors';
import { Ctx, requireSession, requireTenant, type RequestContext } from '../common/request-context';
import { isoDate } from '../common/tenant-data';
import { parse, uuid } from '../common/validation';
import { displayName } from '../comms/comms-common';
import { UploadsService } from '../comms/uploads';
import { sendTable } from '../fees/fee-common';
import { NotificationsService } from '../notifications/notifications.service';
import { TenantDb, type TenantTrx } from '../tenancy/tenant-db.service';

const VIEW = 'service_tasks.view';
const MANAGE = 'service_tasks.manage';
const WORK = 'service_tasks.work';
const VISITORS = 'visitors.manage';
const TENANT_WIDE: Target = { studentId: NO_STUDENT };

const branchTarget = (branchId: string): Target => ({ branchId, studentId: NO_STUDENT });

type TaskRow = {
  id: string;
  branch_id: string;
  title: string;
  description: string | null;
  category: string;
  location: string | null;
  priority: string;
  status: ServiceTaskStatus;
  assignee_membership_id: string | null;
  raised_by_user_id: string;
  due_on: string | null;
  done_at: Date | null;
  created_at: Date;
  updated_at: Date;
};

const CATEGORIES = ['repair', 'cleaning', 'electrical', 'plumbing', 'it', 'other'] as const;
const PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;

/**
 * Service-team tasks with photos and the visitor log (ADR 0011 §10). Managers act
 * over a branch; a worker acts on the tasks assigned to them (self scope, matched
 * by the assignee's user).
 */
@Controller('v1')
export class OperationsController {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly uploads: UploadsService,
  ) {
    uploads.register('task', async (ctx, trx, ownerId) => {
      const t = await this.loadTask(trx, ownerId);
      return !!t && this.canSee(ctx, t.task, t.assigneeUserId);
    });
    uploads.register('visitor', async (ctx, trx, ownerId) => {
      const v = await trx
        .selectFrom('app.visitor')
        .select('branch_id')
        .where('id', '=', ownerId)
        .executeTakeFirst();
      return !!v && this.authz.can(ctx, VISITORS, branchTarget(v.branch_id));
    });
  }

  // ------------------------------------------------------------------ settings

  private async settings(trx: TenantTrx) {
    const s = await trx.selectFrom('app.ops_setting').selectAll().executeTakeFirst();
    return {
      taskPhotoRequired: s?.task_photo_required ?? true,
      visitorRetentionDays: s?.visitor_retention_days ?? 365,
    };
  }

  @Get('operations/settings')
  @RequirePermission(MANAGE)
  async getSettings(@Ctx() ctx: RequestContext) {
    return this.db.run(ctx, async (trx) => ({
      ...(await this.settings(trx)),
      canEdit: this.authz.can(ctx, MANAGE, TENANT_WIDE),
    }));
  }

  @Put('operations/settings')
  @RequirePermission(MANAGE)
  async putSettings(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      z.object({
        taskPhotoRequired: z.boolean(),
        visitorRetentionDays: z.number().int().min(30).max(3650),
      }),
      body,
    );
    this.authz.authorize(ctx, MANAGE, TENANT_WIDE);
    const tenantId = requireTenant(ctx).tenantId;
    return this.db.run(ctx, async (trx) => {
      await trx
        .insertInto('app.ops_setting')
        .values({
          tenant_id: tenantId,
          task_photo_required: b.taskPhotoRequired,
          visitor_retention_days: b.visitorRetentionDays,
          updated_at: new Date(),
        })
        .onConflict((oc) =>
          oc.column('tenant_id').doUpdateSet({
            task_photo_required: b.taskPhotoRequired,
            visitor_retention_days: b.visitorRetentionDays,
            updated_at: new Date(),
          }),
        )
        .execute();
      await this.audit.record(trx, ctx, 'operations.settings_changed', null, b);
      return this.settings(trx);
    });
  }

  // ------------------------------------------------------------------ tasks

  private async loadTask(trx: TenantTrx, id: string) {
    const task = (await trx
      .selectFrom('app.service_task')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst()) as TaskRow | undefined;
    if (!task) return null;
    const assigneeUserId = task.assignee_membership_id
      ? ((
          await trx
            .selectFrom('app.membership')
            .select('user_id')
            .where('id', '=', task.assignee_membership_id)
            .executeTakeFirst()
        )?.user_id ?? null)
      : null;
    return { task, assigneeUserId };
  }

  private isManager(ctx: RequestContext, t: Pick<TaskRow, 'branch_id'>) {
    return this.authz.can(ctx, MANAGE, branchTarget(t.branch_id));
  }

  private isWorker(
    ctx: RequestContext,
    t: Pick<TaskRow, 'branch_id'>,
    assigneeUserId: string | null,
  ) {
    return (
      !!assigneeUserId &&
      this.authz.can(ctx, WORK, {
        branchId: t.branch_id,
        userId: assigneeUserId,
        studentId: NO_STUDENT,
      })
    );
  }

  private canSee(
    ctx: RequestContext,
    t: Pick<TaskRow, 'branch_id'>,
    assigneeUserId: string | null,
  ) {
    return (
      this.isManager(ctx, t) ||
      this.authz.can(ctx, VIEW, {
        branchId: t.branch_id,
        userId: assigneeUserId,
        studentId: NO_STUDENT,
      }) ||
      this.isWorker(ctx, t, assigneeUserId)
    );
  }

  private async event(
    trx: TenantTrx,
    ctx: RequestContext,
    taskId: string,
    kind: 'created' | 'assigned' | 'started' | 'done' | 'reopened' | 'cancelled' | 'note',
    note: string | null,
    fileIds: string[] = [],
  ) {
    const userId = requireSession(ctx).userId;
    await trx
      .insertInto('app.service_task_event')
      .values({
        tenant_id: requireTenant(ctx).tenantId,
        task_id: taskId,
        kind,
        note,
        file_ids: fileIds,
        actor_user_id: userId,
        actor_name: await displayName(trx, userId),
      })
      .execute();
  }

  private async notifyAssignee(
    trx: TenantTrx,
    ctx: RequestContext,
    task: { id: string; title: string; location: string | null },
    membershipId: string,
  ) {
    await this.notifications.queueForMembers(trx, requireTenant(ctx).tenantId, [
      {
        membershipId,
        kind: 'service_task_assigned',
        params: { title: task.title, location: task.location ?? '', taskId: task.id },
        dedupeKey: `task:${task.id}:${membershipId}:${Date.now()}`,
        channels: ['in_app', 'push'],
      },
    ]);
  }

  /** Members a manager can assign in a branch: staff there who hold `service_tasks.work`. */
  private async workers(trx: TenantTrx, branchId: string) {
    const holders = await this.notifications.holders(trx, WORK);
    if (!holders.length) return [];
    return trx
      .selectFrom('app.staff')
      .select(['membership_id', 'full_name', 'designation'])
      .where('branch_id', '=', branchId)
      .where('membership_id', 'in', holders)
      .orderBy('full_name')
      .execute();
  }

  @Get('service-tasks/workers')
  @RequirePermission(MANAGE)
  async listWorkers(@Query() query: unknown, @Ctx() ctx: RequestContext) {
    const q = parse(z.object({ branchId: uuid }), query);
    this.authz.authorize(ctx, MANAGE, branchTarget(q.branchId));
    return this.db.run(ctx, async (trx) => ({
      workers: (await this.workers(trx, q.branchId)).map((w) => ({
        membershipId: w.membership_id,
        name: w.full_name,
        designation: w.designation,
      })),
    }));
  }

  @Get('service-tasks')
  @RequirePermission(VIEW)
  async list(@Query() query: unknown, @Ctx() ctx: RequestContext) {
    const q = parse(
      z.object({
        branchId: uuid.optional(),
        status: z.enum(['open', 'in_progress', 'done', 'cancelled', 'active']).default('active'),
        mine: z.enum(['1', '0']).optional(),
      }),
      query,
    );
    const userId = requireSession(ctx).userId;
    return this.db.run(ctx, async (trx) => {
      let rq = trx
        .selectFrom('app.service_task as t')
        .leftJoin('app.membership as m', 'm.id', 't.assignee_membership_id')
        .leftJoin('app.staff as s', 's.membership_id', 't.assignee_membership_id')
        .selectAll('t')
        .select(['m.user_id as assignee_user_id', 's.full_name as assignee_name'])
        .orderBy(
          sql`case t.priority when 'urgent' then 0 when 'high' then 1 when 'normal' then 2 else 3 end`,
        )
        .orderBy('t.created_at', 'desc')
        .limit(500);
      if (q.branchId) rq = rq.where('t.branch_id', '=', q.branchId);
      rq =
        q.status === 'active'
          ? rq.where('t.status', 'in', ['open', 'in_progress'])
          : rq.where('t.status', '=', q.status);
      if (q.mine === '1') rq = rq.where('m.user_id', '=', userId);
      const rows = await rq.execute();
      const shown = rows.filter((t) => this.canSee(ctx, t as TaskRow, t.assignee_user_id));
      return {
        canRaise: this.authz.holdsAnywhere(ctx, MANAGE),
        tasks: shown.map((t) => ({
          id: t.id,
          branchId: t.branch_id,
          title: t.title,
          category: t.category,
          location: t.location,
          priority: t.priority,
          status: t.status,
          assignee: t.assignee_name,
          mine: t.assignee_user_id === userId,
          dueOn: t.due_on,
          createdAt: t.created_at,
          doneAt: t.done_at,
        })),
      };
    });
  }

  @Post('service-tasks')
  @RequirePermission(MANAGE)
  async create(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      z.object({
        branchId: uuid,
        title: z.string().trim().min(1).max(200),
        description: z.string().trim().max(4000).nullable().optional(),
        category: z.enum(CATEGORIES).default('other'),
        location: z.string().trim().max(200).nullable().optional(),
        priority: z.enum(PRIORITIES).default('normal'),
        dueOn: isoDate.nullable().optional(),
        assigneeMembershipId: uuid.nullable().optional(),
        fileIds: z.array(uuid).max(5).default([]),
      }),
      body,
    );
    this.authz.authorize(ctx, MANAGE, branchTarget(b.branchId));
    const tenantId = requireTenant(ctx).tenantId;
    const out = await this.db.run(ctx, async (trx) => {
      if (
        b.assigneeMembershipId &&
        !(await this.workers(trx, b.branchId)).some(
          (w) => w.membership_id === b.assigneeMembershipId,
        )
      )
        throw badRequest('not_a_worker', 'That person cannot take service tasks in this branch');
      const id = randomUUID();
      await this.uploads.attach(ctx, trx, 'task', id, b.fileIds);
      await trx
        .insertInto('app.service_task')
        .values({
          id,
          tenant_id: tenantId,
          branch_id: b.branchId,
          title: b.title,
          description: b.description ?? null,
          category: b.category,
          location: b.location ?? null,
          priority: b.priority,
          status: 'open',
          assignee_membership_id: b.assigneeMembershipId ?? null,
          raised_by_user_id: requireSession(ctx).userId,
          due_on: b.dueOn ?? null,
          updated_at: new Date(),
        })
        .execute();
      await this.event(trx, ctx, id, 'created', b.description ?? null, b.fileIds);
      if (b.assigneeMembershipId) {
        await this.event(trx, ctx, id, 'assigned', null);
        await this.notifyAssignee(
          trx,
          ctx,
          { id, title: b.title, location: b.location ?? null },
          b.assigneeMembershipId,
        );
      }
      return { id };
    });
    this.notifications.kick(tenantId);
    return out;
  }

  @Get('service-tasks/:serviceTaskId')
  @RequirePermission(VIEW)
  async get(@Param('serviceTaskId') serviceTaskId: string, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, serviceTaskId);
    return this.db.run(ctx, async (trx) => {
      const t = await this.loadTask(trx, id);
      if (!t || !this.canSee(ctx, t.task, t.assigneeUserId)) throw notFound('Task');
      const events = await trx
        .selectFrom('app.service_task_event')
        .selectAll()
        .where('task_id', '=', id)
        .orderBy('created_at')
        .execute();
      const files = await this.uploads.describe(
        trx,
        events.flatMap((e) => e.file_ids),
      );
      const assignee = t.task.assignee_membership_id
        ? await trx
            .selectFrom('app.staff')
            .select('full_name')
            .where('membership_id', '=', t.task.assignee_membership_id)
            .executeTakeFirst()
        : undefined;
      const manager = this.isManager(ctx, t.task);
      const worker = this.isWorker(ctx, t.task, t.assigneeUserId);
      const { taskPhotoRequired } = await this.settings(trx);
      const s = t.task.status;
      return {
        id,
        branchId: t.task.branch_id,
        title: t.task.title,
        description: t.task.description,
        category: t.task.category,
        location: t.task.location,
        priority: t.task.priority,
        status: s,
        dueOn: t.task.due_on,
        doneAt: t.task.done_at,
        createdAt: t.task.created_at,
        assigneeMembershipId: t.task.assignee_membership_id,
        assignee: assignee?.full_name ?? null,
        photoRequired: taskPhotoRequired,
        actions: {
          assign: manager && (s === 'open' || s === 'in_progress'),
          start: worker && s === 'open',
          done: worker && (s === 'open' || s === 'in_progress'),
          reopen: manager && (s === 'done' || s === 'cancelled'),
          cancel: manager && (s === 'open' || s === 'in_progress'),
          note: manager || worker,
        },
        history: events.map((e) => ({
          id: e.id,
          kind: e.kind,
          note: e.note,
          actor: e.actor_name,
          at: e.created_at,
          files: e.file_ids.map((f) => files.get(f)).filter(Boolean),
        })),
      };
    });
  }

  @Post('service-tasks/:serviceTaskId/action')
  @HttpCode(200)
  @RequirePermission(VIEW)
  async act(
    @Param('serviceTaskId') serviceTaskId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, serviceTaskId);
    const b = parse(
      z.object({
        action: z.enum(['assign', 'start', 'done', 'reopen', 'cancel', 'note']),
        note: z.string().trim().max(2000).nullable().optional(),
        fileIds: z.array(uuid).max(5).default([]),
        assigneeMembershipId: uuid.optional(),
      }),
      body,
    );
    const tenantId = requireTenant(ctx).tenantId;
    const out = await this.db.run(ctx, async (trx) => {
      const t = await this.loadTask(trx, id);
      if (!t || !this.canSee(ctx, t.task, t.assigneeUserId)) throw notFound('Task');
      const manager = this.isManager(ctx, t.task);
      const worker = this.isWorker(ctx, t.task, t.assigneeUserId);
      const s = t.task.status;
      const active = s === 'open' || s === 'in_progress';
      const refuse = () => conflict('not_allowed', 'That change is not possible for this task now');
      let next: ServiceTaskStatus | null = null;
      switch (b.action) {
        case 'assign': {
          this.authz.authorize(ctx, MANAGE, branchTarget(t.task.branch_id));
          if (!active) throw refuse();
          if (!b.assigneeMembershipId) throw badRequest('assignee_required', 'Choose who does it');
          if (
            !(await this.workers(trx, t.task.branch_id)).some(
              (w) => w.membership_id === b.assigneeMembershipId,
            )
          )
            throw badRequest(
              'not_a_worker',
              'That person cannot take service tasks in this branch',
            );
          await trx
            .updateTable('app.service_task')
            .set({
              assignee_membership_id: b.assigneeMembershipId,
              status: 'open',
              updated_at: new Date(),
            })
            .where('id', '=', id)
            .execute();
          await this.uploads.attach(ctx, trx, 'task', id, b.fileIds);
          await this.event(trx, ctx, id, 'assigned', b.note ?? null, b.fileIds);
          await this.notifyAssignee(trx, ctx, t.task, b.assigneeMembershipId);
          return { status: 'open' };
        }
        case 'start':
          if (!worker) throw refuse();
          if (s !== 'open') throw refuse();
          next = 'in_progress';
          break;
        case 'done': {
          if (!worker) throw refuse();
          if (!active) throw refuse();
          const { taskPhotoRequired } = await this.settings(trx);
          if (taskPhotoRequired && !b.fileIds.length)
            throw badRequest('photo_required', 'Add a photo of the finished work');
          next = 'done';
          break;
        }
        case 'reopen':
          this.authz.authorize(ctx, MANAGE, branchTarget(t.task.branch_id));
          if (active) throw refuse();
          next = 'open';
          break;
        case 'cancel':
          this.authz.authorize(ctx, MANAGE, branchTarget(t.task.branch_id));
          if (!active) throw refuse();
          next = 'cancelled';
          break;
        case 'note':
          if (!manager && !worker) throw refuse();
          if (!b.note && !b.fileIds.length)
            throw badRequest('empty', 'Write a note or add a photo');
          break;
      }
      await this.uploads.attach(ctx, trx, 'task', id, b.fileIds);
      if (next) {
        const updated = await trx
          .updateTable('app.service_task')
          .set({
            status: next,
            done_at: next === 'done' ? new Date() : null,
            updated_at: new Date(),
          })
          .where('id', '=', id)
          .where('status', '=', s)
          .executeTakeFirst();
        if (!updated.numUpdatedRows)
          throw conflict('changed', 'Someone else changed this task; reload it');
      }
      const kind =
        b.action === 'start'
          ? 'started'
          : b.action === 'reopen'
            ? 'reopened'
            : b.action === 'cancel'
              ? 'cancelled'
              : b.action;
      await this.event(trx, ctx, id, kind, b.note ?? null, b.fileIds);
      if (b.action === 'reopen' && t.task.assignee_membership_id)
        await this.notifyAssignee(trx, ctx, t.task, t.task.assignee_membership_id);
      return { status: next ?? s };
    });
    this.notifications.kick(tenantId);
    return out;
  }

  // ------------------------------------------------------------------ visitors

  @Get('visitors')
  @RequirePermission(VISITORS)
  async visitors(
    @Query() query: unknown,
    @Ctx() ctx: RequestContext,
    @Res({ passthrough: true }) res: Response,
  ) {
    const q = parse(
      z.object({
        branchId: uuid,
        inside: z.enum(['1', '0']).optional(),
        from: isoDate.optional(),
        to: isoDate.optional(),
        format: z.enum(['json', 'csv', 'xlsx']).default('json'),
      }),
      query,
    );
    this.authz.authorize(ctx, VISITORS, branchTarget(q.branchId));
    const tz = requireTenant(ctx).timezone;
    const rows = await this.db.run(ctx, async (trx) => {
      let rq = trx
        .selectFrom('app.visitor as v')
        .leftJoin('app.staff as s', 's.id', 'v.host_staff_id')
        .leftJoin('app.student as st', 'st.id', 'v.student_id')
        .selectAll('v')
        .select(['s.full_name as host_name', 'st.full_name as student_name'])
        .where('v.branch_id', '=', q.branchId)
        .orderBy('v.checked_in_at', 'desc')
        .limit(2000);
      if (q.inside === '1') rq = rq.where('v.checked_out_at', 'is', null);
      if (q.from)
        rq = rq.where(sql<string>`(v.checked_in_at at time zone ${tz})::date`, '>=', q.from);
      if (q.to) rq = rq.where(sql<string>`(v.checked_in_at at time zone ${tz})::date`, '<=', q.to);
      return rq.execute();
    });
    if (q.format !== 'json') {
      const fmt = (d: Date | null) =>
        d
          ? new Intl.DateTimeFormat('en-GB', {
              timeZone: tz,
              dateStyle: 'short',
              timeStyle: 'short',
            }).format(d)
          : '';
      sendTable(res, 'visitors', q.format, [
        ['Name', 'Phone', 'Purpose', 'To see', 'Student', 'ID shown', 'Badge', 'In', 'Out', 'Note'],
        ...rows.map((v) => [
          v.name,
          v.phone,
          v.purpose,
          v.host_name ?? v.host_text,
          v.student_name,
          v.id_proof,
          v.badge_no,
          fmt(v.checked_in_at),
          fmt(v.checked_out_at),
          v.note,
        ]),
      ]);
      return;
    }
    return {
      visitors: rows.map((v) => ({
        id: v.id,
        name: v.name,
        phone: v.phone,
        purpose: v.purpose,
        host: v.host_name ?? v.host_text,
        student: v.student_name,
        idProof: v.id_proof,
        badgeNo: v.badge_no,
        hasPhoto: !!v.photo_file_id,
        note: v.note,
        checkedInAt: v.checked_in_at,
        checkedOutAt: v.checked_out_at,
      })),
    };
  }

  @Post('visitors')
  @RequirePermission(VISITORS)
  async checkIn(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      z.object({
        branchId: uuid,
        name: z.string().trim().min(1).max(120),
        phone: z.string().trim().max(20).nullable().optional(),
        purpose: z.string().trim().min(1).max(200),
        hostStaffId: uuid.nullable().optional(),
        hostText: z.string().trim().max(120).nullable().optional(),
        studentId: uuid.nullable().optional(),
        idProof: z.string().trim().max(80).nullable().optional(),
        badgeNo: z.string().trim().max(20).nullable().optional(),
        photoFileId: uuid.nullable().optional(),
        note: z.string().trim().max(500).nullable().optional(),
      }),
      body,
    );
    this.authz.authorize(ctx, VISITORS, branchTarget(b.branchId));
    const tenantId = requireTenant(ctx).tenantId;
    return this.db.run(ctx, async (trx) => {
      if (b.hostStaffId) {
        const s = await trx
          .selectFrom('app.staff')
          .select('branch_id')
          .where('id', '=', b.hostStaffId)
          .executeTakeFirst();
        if (!s || s.branch_id !== b.branchId)
          throw badRequest('unknown_staff', 'That staff member is not in this branch');
      }
      if (b.studentId) {
        const s = await trx
          .selectFrom('app.student')
          .select('branch_id')
          .where('id', '=', b.studentId)
          .executeTakeFirst();
        if (!s || s.branch_id !== b.branchId)
          throw badRequest('unknown_student', 'That student is not in this branch');
      }
      const id = randomUUID();
      if (b.photoFileId) await this.uploads.attach(ctx, trx, 'visitor', id, [b.photoFileId]);
      await trx
        .insertInto('app.visitor')
        .values({
          id,
          tenant_id: tenantId,
          branch_id: b.branchId,
          name: b.name,
          phone: b.phone ?? null,
          purpose: b.purpose,
          host_staff_id: b.hostStaffId ?? null,
          host_text: b.hostStaffId ? null : (b.hostText ?? null),
          student_id: b.studentId ?? null,
          id_proof: b.idProof ?? null,
          badge_no: b.badgeNo ?? null,
          photo_file_id: b.photoFileId ?? null,
          note: b.note ?? null,
          checked_in_at: new Date(),
          checked_in_by_user_id: requireSession(ctx).userId,
        })
        .execute();
      return { id };
    });
  }

  @Post('visitors/:visitorId/checkout')
  @HttpCode(200)
  @RequirePermission(VISITORS)
  async checkOut(@Param('visitorId') visitorId: string, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, visitorId);
    return this.db.run(ctx, async (trx) => {
      const v = await trx
        .selectFrom('app.visitor')
        .select(['branch_id', 'checked_out_at'])
        .where('id', '=', id)
        .executeTakeFirst();
      if (!v) throw notFound('Visitor');
      this.authz.authorize(ctx, VISITORS, branchTarget(v.branch_id));
      if (v.checked_out_at) return { checkedOutAt: v.checked_out_at };
      const at = new Date();
      await trx
        .updateTable('app.visitor')
        .set({ checked_out_at: at, checked_out_by_user_id: requireSession(ctx).userId })
        .where('id', '=', id)
        .where('checked_out_at', 'is', null)
        .execute();
      return { checkedOutAt: at };
    });
  }

  @Get('visitors/:visitorId/photo')
  @RequirePermission(VISITORS)
  async photo(@Param('visitorId') visitorId: string, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, visitorId);
    const fileId = await this.db.run(ctx, async (trx) => {
      const v = await trx
        .selectFrom('app.visitor')
        .select(['branch_id', 'photo_file_id'])
        .where('id', '=', id)
        .executeTakeFirst();
      if (!v) throw notFound('Visitor');
      this.authz.authorize(ctx, VISITORS, branchTarget(v.branch_id));
      if (!v.photo_file_id) throw notFound('Photo');
      return v.photo_file_id;
    });
    return this.uploads.link(ctx, fileId);
  }
}

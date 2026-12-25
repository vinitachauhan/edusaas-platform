import { Body, Controller, Get, HttpCode, Param, Post, Put, Query } from '@nestjs/common';
import { sql } from 'kysely';
import { z } from '@edusaas/config';
import type { OfficeWindow } from '@edusaas/db';
import { isOpen, nextOpening, validateWindows } from '@edusaas/domain';
import { covers, type Target } from '@edusaas/permissions';
import { NO_STUDENT } from '../attendance/attendance.service';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../authz/authorization.service';
import { RequirePermission } from '../authz/decorators';
import { AppError, badRequest, conflict, forbidden, notFound } from '../common/errors';
import {
  Ctx,
  requireMember,
  requireSession,
  requireTenant,
  type RequestContext,
} from '../common/request-context';
import { parse, uuid } from '../common/validation';
import { NotificationsService } from '../notifications/notifications.service';
import type { GroupTree } from '../org/group-tree';
import { PeopleService } from '../people/people.service';
import { TenantDb, type TenantTrx } from '../tenancy/tenant-db.service';
import { type Conversation, chatNames, notifyChat } from './chat-notify';
import { isoDateTime } from './comms-common';

const SEND = 'messages.send';
const MODERATE = 'messages.moderate';

const windowsSchema = z
  .array(
    z.object({
      weekday: z.number().int().min(1).max(7),
      start: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
      end: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
    }),
  )
  .max(21);

/**
 * Teacher–parent chat (ADR 0011 §3): one conversation per teacher, guardian and
 * student. Parents reach the teachers whose `messages.send` grant covers their
 * child's section; teachers reach the guardians of students their grant covers.
 * Office hours hold or block parents' messages; moderators act on reports.
 */
@Controller('v1/messages')
export class MessagesController {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly people: PeopleService,
    private readonly notifications: NotificationsService,
  ) {}

  // ------------------------------------------------------------------ helpers

  /** Does a staff grant of messages.send cover this section, for any subject? */
  private staffCovers(ctx: RequestContext, tree: GroupTree, groupId: string): boolean {
    const m = requireMember(ctx);
    const target: Target = { ...tree.target(groupId), studentId: NO_STUDENT };
    return m.grants.some((g) => {
      if (g.permission !== SEND) return false;
      if (g.scope.type === 'self' || g.scope.type === 'linked_children') return false;
      if (g.scope.type === 'subject_in_group') return !!target.groupIds?.includes(g.scope.groupId);
      return covers(g.scope, target, m.subject);
    });
  }

  /** Teachers a parent may message about a child: messages.send at the section or class. */
  private async teachersFor(trx: TenantTrx, tree: GroupTree, groupId: string) {
    const chain = tree.chain(groupId).map((g) => g.id);
    const rows = await trx
      .selectFrom('app.role_assignment as ra')
      .innerJoin('app.role_permission as rp', (j) =>
        j.onRef('rp.role_id', '=', 'ra.role_id').on('rp.permission_key', '=', SEND),
      )
      .innerJoin('app.role as r', 'r.id', 'ra.role_id')
      .innerJoin('app.membership as m', 'm.id', 'ra.membership_id')
      .innerJoin('identity.user_account as u', 'u.id', 'm.user_id')
      .leftJoin('app.staff as s', 's.membership_id', 'm.id')
      .leftJoin('app.subject as sub', 'sub.id', 'ra.subject_id')
      .select([
        'ra.membership_id',
        'ra.scope_type',
        'r.name as role',
        'sub.name as subject',
        sql<string>`coalesce(s.full_name, u.display_name)`.as('name'),
      ])
      .where('ra.group_id', 'in', chain)
      .where('ra.scope_type', 'in', ['group', 'subject_in_group'])
      .where('r.enabled', '=', true)
      .where('m.status', '=', 'active')
      .execute();
    const out = new Map<string, { membershipId: string; name: string; roles: string[] }>();
    for (const r of rows) {
      const label = r.subject ? r.subject : r.role;
      const e = out.get(r.membership_id) ?? {
        membershipId: r.membership_id,
        name: r.name,
        roles: [],
      };
      if (!e.roles.includes(label)) e.roles.push(label);
      out.set(r.membership_id, e);
    }
    return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  /** The guardian records of the signed-in person for a student. */
  private async myGuardianFor(trx: TenantTrx, studentId: string, membershipId: string) {
    return trx
      .selectFrom('app.guardian as g')
      .innerJoin('app.student_guardian as sg', 'sg.guardian_id', 'g.id')
      .select(['g.id', 'g.membership_id'])
      .where('sg.student_id', '=', studentId)
      .where('g.membership_id', '=', membershipId)
      .executeTakeFirst();
  }

  private side(c: Conversation, me: string): 'staff' | 'guardian' | null {
    if (c.staff_membership_id === me) return 'staff';
    if (c.guardian_membership_id === me) return 'guardian';
    return null;
  }

  private async officeHours(trx: TenantTrx, staffMembershipId: string) {
    const own = await trx
      .selectFrom('app.office_hours')
      .select('windows')
      .where('membership_id', '=', staffMembershipId)
      .executeTakeFirst();
    const s = await trx
      .selectFrom('app.comms_setting')
      .select(['office_hours', 'office_hours_mode'])
      .executeTakeFirst();
    const windows: OfficeWindow[] = own?.windows?.length ? own.windows : (s?.office_hours ?? []);
    return { windows, mode: s?.office_hours_mode ?? 'hold' };
  }

  private async loadConversation(trx: TenantTrx, id: string) {
    return trx
      .selectFrom('app.conversation')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst() as Promise<Conversation | undefined>;
  }

  /** A participant, or a moderator over the student's section (audited). */
  private async access(
    ctx: RequestContext,
    trx: TenantTrx,
    id: string,
  ): Promise<{ c: Conversation; side: 'staff' | 'guardian' | 'moderator'; tree: GroupTree }> {
    const c = await this.loadConversation(trx, id);
    if (!c) throw notFound('Conversation');
    const tree = await this.people.tree(ctx, trx);
    const side = this.side(c, requireMember(ctx).membershipId);
    if (side) return { c, side, tree };
    if (await this.canModerate(ctx, trx, tree, c.student_id)) return { c, side: 'moderator', tree };
    throw notFound('Conversation');
  }

  private async canModerate(
    ctx: RequestContext,
    trx: TenantTrx,
    tree: GroupTree,
    studentId: string,
  ) {
    const s = await trx
      .selectFrom('app.student')
      .select('group_id')
      .where('id', '=', studentId)
      .executeTakeFirst();
    if (!s) return false;
    return this.authz.can(ctx, MODERATE, { ...tree.target(s.group_id), studentId: NO_STUDENT });
  }

  // ------------------------------------------------------------------ contacts and threads

  /** Who the caller can message about a student. */
  @Get('contacts')
  @RequirePermission(SEND)
  async contacts(@Query() query: unknown, @Ctx() ctx: RequestContext) {
    const q = parse(z.object({ studentId: uuid }), query);
    const me = requireMember(ctx).membershipId;
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const s = await trx
        .selectFrom('app.student')
        .select(['id', 'full_name', 'group_id'])
        .where('id', '=', q.studentId)
        .executeTakeFirst();
      if (!s) throw notFound('Student');
      const mine = await this.myGuardianFor(trx, s.id, me);
      if (mine && this.authz.can(ctx, SEND, { studentId: s.id }))
        return {
          side: 'guardian' as const,
          student: { id: s.id, name: s.full_name },
          teachers: (await this.teachersFor(trx, tree, s.group_id)).filter(
            (t) => t.membershipId !== me,
          ),
          guardians: [],
        };
      if (!this.staffCovers(ctx, tree, s.group_id)) throw forbidden();
      const guardians = await trx
        .selectFrom('app.guardian as g')
        .innerJoin('app.student_guardian as sg', 'sg.guardian_id', 'g.id')
        .select(['g.id', 'g.full_name', 'g.membership_id', 'sg.relationship'])
        .where('sg.student_id', '=', s.id)
        .orderBy('g.full_name')
        .execute();
      return {
        side: 'staff' as const,
        student: { id: s.id, name: s.full_name },
        teachers: [],
        guardians: guardians.map((g) => ({
          guardianId: g.id,
          name: g.full_name,
          relationship: g.relationship,
          hasAccount: !!g.membership_id,
        })),
      };
    });
  }

  @Post('conversations')
  @RequirePermission(SEND)
  async start(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      z.object({
        studentId: uuid,
        staffMembershipId: uuid.optional(),
        guardianId: uuid.optional(),
      }),
      body,
    );
    const tenantId = requireTenant(ctx).tenantId;
    const me = requireMember(ctx).membershipId;
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const s = await trx
        .selectFrom('app.student')
        .select(['id', 'group_id'])
        .where('id', '=', b.studentId)
        .executeTakeFirst();
      if (!s) throw notFound('Student');
      let staff: string;
      let guardian: { id: string; membership_id: string | null } | undefined;
      const mine = await this.myGuardianFor(trx, s.id, me);
      if (b.staffMembershipId && mine) {
        if (!this.authz.can(ctx, SEND, { studentId: s.id })) throw forbidden();
        const teachers = await this.teachersFor(trx, tree, s.group_id);
        if (!teachers.some((t) => t.membershipId === b.staffMembershipId))
          throw badRequest(
            'not_a_teacher',
            "You can message your child's class teacher and subject teachers",
          );
        staff = b.staffMembershipId;
        guardian = mine;
      } else if (b.guardianId) {
        if (!this.staffCovers(ctx, tree, s.group_id)) throw forbidden();
        guardian = await trx
          .selectFrom('app.guardian as g')
          .innerJoin('app.student_guardian as sg', 'sg.guardian_id', 'g.id')
          .select(['g.id', 'g.membership_id'])
          .where('sg.student_id', '=', s.id)
          .where('g.id', '=', b.guardianId)
          .executeTakeFirst();
        if (!guardian) throw notFound('Parent');
        if (!guardian.membership_id)
          throw conflict(
            'no_account',
            'This parent has not signed in yet, so they cannot receive messages',
          );
        staff = me;
      } else throw badRequest('who', 'Choose who to message');
      const existing = await trx
        .selectFrom('app.conversation')
        .select('id')
        .where('staff_membership_id', '=', staff)
        .where('guardian_id', '=', guardian.id)
        .where('student_id', '=', s.id)
        .executeTakeFirst();
      if (existing) return { id: existing.id, created: false };
      const row = await trx
        .insertInto('app.conversation')
        .values({
          tenant_id: tenantId,
          student_id: s.id,
          staff_membership_id: staff,
          guardian_id: guardian.id,
          guardian_membership_id: guardian.membership_id!,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      return { id: row.id, created: true };
    });
  }

  @Get('conversations')
  @RequirePermission(SEND)
  async list(@Ctx() ctx: RequestContext) {
    const me = requireMember(ctx).membershipId;
    return this.db.run(ctx, async (trx) => {
      const convs = (await trx
        .selectFrom('app.conversation')
        .selectAll()
        .where((eb) =>
          eb.or([eb('staff_membership_id', '=', me), eb('guardian_membership_id', '=', me)]),
        )
        .orderBy(sql`coalesce(last_message_at, created_at)`, 'desc')
        .limit(200)
        .execute()) as Conversation[];
      const names = await chatNames(trx, convs);
      const unread = convs.length
        ? await sql<{ conversation_id: string; n: string }>`
            select m.conversation_id, count(*) n
            from app.chat_message m join app.conversation c on c.id = m.conversation_id
            where m.conversation_id in (${sql.join(convs.map((c) => c.id))})
              and ((c.staff_membership_id = ${me} and m.sender_side = 'guardian'
                    and (c.staff_read_at is null or m.created_at > c.staff_read_at))
                or (c.guardian_membership_id = ${me} and m.sender_side = 'staff'
                    and (c.guardian_read_at is null or m.created_at > c.guardian_read_at)))
            group by m.conversation_id`.execute(trx)
        : { rows: [] };
      const counts = new Map(unread.rows.map((r) => [r.conversation_id, Number(r.n)]));
      return {
        unread: [...counts.values()].reduce((a, b) => a + b, 0),
        conversations: convs.map((c) => {
          const side = this.side(c, me)!;
          return {
            id: c.id,
            side,
            with:
              names.member.get(
                side === 'staff' ? c.guardian_membership_id : c.staff_membership_id,
              ) ?? '',
            student: names.student.get(c.student_id) ?? '',
            studentId: c.student_id,
            status: c.status,
            lastMessageAt: c.last_message_at,
            unread: counts.get(c.id) ?? 0,
          };
        }),
      };
    });
  }

  @Get('conversations/:conversationId')
  @RequirePermission(SEND)
  async thread(
    @Param('conversationId') conversationId: string,
    @Query() query: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, conversationId);
    const q = parse(z.object({ after: isoDateTime.optional() }), query);
    const tz = requireTenant(ctx).timezone;
    return this.db.run(ctx, async (trx) => {
      const { c, side } = await this.access(ctx, trx, id);
      if (side === 'moderator' && !q.after)
        await this.audit.record(trx, ctx, 'conversation.viewed_by_moderator', {
          type: 'conversation',
          id,
        });
      let mq = trx
        .selectFrom('app.chat_message')
        .select([
          'id',
          'sender_side',
          'body',
          'after_hours',
          'created_at',
          'reported_at',
          'hidden_at',
          'hidden_reason',
        ])
        .where('conversation_id', '=', id)
        .orderBy('created_at')
        .limit(500);
      if (q.after) mq = mq.where('created_at', '>', new Date(q.after));
      const messages = await mq.execute();
      const names = await chatNames(trx, [c]);
      const hours = await this.officeHours(trx, c.staff_membership_id);
      const now = new Date();
      return {
        id: c.id,
        side,
        status: c.status,
        closedReason: c.closed_reason,
        student: names.student.get(c.student_id) ?? '',
        staff: names.member.get(c.staff_membership_id) ?? '',
        guardian: names.member.get(c.guardian_membership_id) ?? '',
        officeHours: {
          windows: hours.windows,
          mode: hours.mode,
          open: isOpen(hours.windows, now, tz),
          nextOpening: nextOpening(hours.windows, now, tz),
          timezone: tz,
        },
        // The other side's read pointer, for "seen".
        otherReadAt:
          side === 'staff' ? c.guardian_read_at : side === 'guardian' ? c.staff_read_at : null,
        messages: messages.map((m) => ({
          id: m.id,
          from: m.sender_side,
          mine: m.sender_side === side,
          body: m.hidden_at && side !== 'moderator' ? null : m.body,
          hidden: !!m.hidden_at,
          hiddenReason: side === 'moderator' ? m.hidden_reason : null,
          afterHours: m.after_hours,
          reported: !!m.reported_at,
          at: m.created_at,
        })),
      };
    });
  }

  @Post('conversations/:conversationId/messages')
  @RequirePermission(SEND)
  async send(
    @Param('conversationId') conversationId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, conversationId);
    const b = parse(z.object({ body: z.string().trim().min(1).max(2000) }), body);
    const tenant = requireTenant(ctx);
    const me = requireMember(ctx).membershipId;
    const out = await this.db.run(ctx, async (trx) => {
      const c = await this.loadConversation(trx, id);
      if (!c) throw notFound('Conversation');
      const side = this.side(c, me);
      if (!side) throw notFound('Conversation');
      if (c.status === 'closed')
        throw conflict('conversation_closed', 'This conversation was closed by a moderator');
      const now = new Date();
      let afterHours = false;
      let dueAt: Date | null = null;
      if (side === 'guardian') {
        const hours = await this.officeHours(trx, c.staff_membership_id);
        if (!isOpen(hours.windows, now, tenant.timezone)) {
          const next = nextOpening(hours.windows, now, tenant.timezone);
          if (hours.mode === 'block')
            throw new AppError(
              409,
              'outside_office_hours',
              'The teacher takes messages during office hours only',
              {
                nextOpening: next,
              },
            );
          afterHours = true;
          dueAt = next;
        }
      }
      const m = await trx
        .insertInto('app.chat_message')
        .values({
          tenant_id: tenant.tenantId,
          conversation_id: id,
          sender_membership_id: me,
          sender_side: side,
          body: b.body,
          after_hours: afterHours,
        })
        .returning(['id', 'created_at'])
        .executeTakeFirstOrThrow();
      await trx
        .updateTable('app.conversation')
        .set({
          last_message_at: m.created_at,
          ...(side === 'staff'
            ? { staff_read_at: m.created_at }
            : { guardian_read_at: m.created_at }),
          ...(afterHours && dueAt ? { staff_notify_due_at: dueAt } : {}),
        })
        .where('id', '=', id)
        .execute();
      if (!afterHours) await notifyChat(this.notifications, trx, tenant.tenantId, c, side, now);
      return { id: m.id, at: m.created_at, afterHours, notifyAt: dueAt };
    });
    this.notifications.kick(tenant.tenantId);
    return out;
  }

  @Post('conversations/:conversationId/read')
  @HttpCode(204)
  @RequirePermission(SEND)
  async read(@Param('conversationId') conversationId: string, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, conversationId);
    const me = requireMember(ctx).membershipId;
    await this.db.run(ctx, async (trx) => {
      const c = await this.loadConversation(trx, id);
      const side = c && this.side(c, me);
      if (!c || !side) throw notFound('Conversation');
      await trx
        .updateTable('app.conversation')
        .set(side === 'staff' ? { staff_read_at: new Date() } : { guardian_read_at: new Date() })
        .where('id', '=', id)
        .execute();
    });
  }

  @Post('chat/:chatMessageId/report')
  @HttpCode(200)
  @RequirePermission(SEND)
  async report(
    @Param('chatMessageId') chatMessageId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, chatMessageId);
    const b = parse(z.object({ reason: z.string().trim().min(3).max(300) }), body);
    const me = requireMember(ctx).membershipId;
    return this.db.run(ctx, async (trx) => {
      const m = await trx
        .selectFrom('app.chat_message')
        .select(['conversation_id', 'sender_side'])
        .where('id', '=', id)
        .executeTakeFirst();
      if (!m) throw notFound('Message');
      const c = await this.loadConversation(trx, m.conversation_id);
      const side = c && this.side(c, me);
      if (!c || !side) throw notFound('Message');
      if (m.sender_side === side)
        throw badRequest('own_message', 'You cannot report your own message');
      await trx
        .updateTable('app.chat_message')
        .set({
          reported_at: new Date(),
          reported_by_user_id: requireSession(ctx).userId,
          report_reason: b.reason,
        })
        .where('id', '=', id)
        .execute();
      await trx
        .updateTable('app.conversation')
        .set({ reported: true })
        .where('id', '=', c.id)
        .execute();
      await this.audit.record(
        trx,
        ctx,
        'chat_message.reported',
        { type: 'chat_message', id },
        { reason: b.reason },
      );
      return { reported: true };
    });
  }

  // ------------------------------------------------------------------ moderation

  @Get('moderation')
  @RequirePermission(MODERATE)
  async moderation(@Ctx() ctx: RequestContext) {
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const convs = (await trx
        .selectFrom('app.conversation as c')
        .innerJoin('app.student as s', 's.id', 'c.student_id')
        .selectAll('c')
        .select('s.group_id')
        .where('c.reported', '=', true)
        .orderBy('c.last_message_at', 'desc')
        .limit(200)
        .execute()) as (Conversation & { group_id: string })[];
      const mine = convs.filter((c) =>
        this.authz.can(ctx, MODERATE, { ...tree.target(c.group_id), studentId: NO_STUDENT }),
      );
      const names = await chatNames(trx, mine);
      const reports = mine.length
        ? await trx
            .selectFrom('app.chat_message')
            .select([
              'conversation_id',
              'id',
              'body',
              'report_reason',
              'reported_at',
              'hidden_at',
              'sender_side',
            ])
            .where(
              'conversation_id',
              'in',
              mine.map((c) => c.id),
            )
            .where('reported_at', 'is not', null)
            .orderBy('reported_at', 'desc')
            .execute()
        : [];
      return {
        conversations: mine.map((c) => ({
          id: c.id,
          staff: names.member.get(c.staff_membership_id) ?? '',
          guardian: names.member.get(c.guardian_membership_id) ?? '',
          student: names.student.get(c.student_id) ?? '',
          group: tree.displayName(c.group_id),
          status: c.status,
          reports: reports
            .filter((r) => r.conversation_id === c.id)
            .map((r) => ({
              messageId: r.id,
              from: r.sender_side,
              body: r.body,
              reason: r.report_reason,
              at: r.reported_at,
              hidden: !!r.hidden_at,
            })),
        })),
      };
    });
  }

  @Post('chat/:chatMessageId/hide')
  @HttpCode(200)
  @RequirePermission(MODERATE)
  async hide(
    @Param('chatMessageId') chatMessageId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, chatMessageId);
    const b = parse(z.object({ reason: z.string().trim().min(3).max(300) }), body);
    return this.db.run(ctx, async (trx) => {
      const m = await trx
        .selectFrom('app.chat_message')
        .select('conversation_id')
        .where('id', '=', id)
        .executeTakeFirst();
      if (!m) throw notFound('Message');
      const c = await this.loadConversation(trx, m.conversation_id);
      const tree = await this.people.tree(ctx, trx);
      if (!c || !(await this.canModerate(ctx, trx, tree, c.student_id))) throw notFound('Message');
      await trx
        .updateTable('app.chat_message')
        .set({
          hidden_at: new Date(),
          hidden_by_user_id: requireSession(ctx).userId,
          hidden_reason: b.reason,
        })
        .where('id', '=', id)
        .execute();
      await this.audit.record(
        trx,
        ctx,
        'chat_message.hidden',
        { type: 'chat_message', id },
        { reason: b.reason, conversationId: c.id },
      );
      return { hidden: true };
    });
  }

  @Post('conversations/:conversationId/moderate')
  @HttpCode(200)
  @RequirePermission(MODERATE)
  async moderate(
    @Param('conversationId') conversationId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, conversationId);
    const b = parse(
      z.object({
        action: z.enum(['close', 'reopen', 'dismiss']),
        reason: z.string().trim().min(3).max(300).optional(),
      }),
      body,
    );
    if (b.action === 'close' && !b.reason)
      throw badRequest('reason_required', 'Say why the conversation is closed');
    return this.db.run(ctx, async (trx) => {
      const c = await this.loadConversation(trx, id);
      const tree = await this.people.tree(ctx, trx);
      if (!c || !(await this.canModerate(ctx, trx, tree, c.student_id)))
        throw notFound('Conversation');
      const set =
        b.action === 'close'
          ? {
              status: 'closed' as const,
              closed_reason: b.reason!,
              closed_by_user_id: requireSession(ctx).userId,
            }
          : b.action === 'reopen'
            ? { status: 'open' as const, closed_reason: null, closed_by_user_id: null }
            : { reported: false };
      await trx.updateTable('app.conversation').set(set).where('id', '=', id).execute();
      await this.audit.record(
        trx,
        ctx,
        `conversation.${b.action}`,
        { type: 'conversation', id },
        { reason: b.reason ?? null },
      );
      return { id, action: b.action };
    });
  }

  // ------------------------------------------------------------------ office hours

  @Get('office-hours')
  @RequirePermission(SEND)
  async getHours(@Ctx() ctx: RequestContext) {
    const me = requireMember(ctx).membershipId;
    return this.db.run(ctx, async (trx) => {
      const own = await trx
        .selectFrom('app.office_hours')
        .select('windows')
        .where('membership_id', '=', me)
        .executeTakeFirst();
      const s = await trx
        .selectFrom('app.comms_setting')
        .select(['office_hours', 'office_hours_mode'])
        .executeTakeFirst();
      return {
        mine: own?.windows ?? null,
        organisationDefault: s?.office_hours ?? [],
        mode: s?.office_hours_mode ?? 'hold',
        timezone: requireTenant(ctx).timezone,
      };
    });
  }

  /** A staff member's own windows; an empty list goes back to the organisation's. */
  @Put('office-hours')
  @RequirePermission(SEND)
  async setHours(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(z.object({ windows: windowsSchema }), body);
    const errors = validateWindows(b.windows);
    if (errors.length) throw badRequest('invalid_windows', errors.join('; '));
    const me = requireMember(ctx).membershipId;
    const tenantId = requireTenant(ctx).tenantId;
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      if (!tree.groups.some((g) => this.staffCovers(ctx, tree, g.id)))
        throw forbidden('Office hours are for teachers');
      if (!b.windows.length)
        await trx.deleteFrom('app.office_hours').where('membership_id', '=', me).execute();
      else
        await trx
          .insertInto('app.office_hours')
          .values({
            tenant_id: tenantId,
            membership_id: me,
            windows: JSON.stringify(b.windows),
            updated_at: new Date(),
          })
          .onConflict((oc) =>
            oc
              .columns(['tenant_id', 'membership_id'])
              .doUpdateSet({ windows: JSON.stringify(b.windows), updated_at: new Date() }),
          )
          .execute();
      return { windows: b.windows };
    });
  }
}

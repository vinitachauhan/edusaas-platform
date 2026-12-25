import { Body, Controller, Get, HttpCode, Param, Post, Put, Query } from '@nestjs/common';
import { sql } from 'kysely';
import { z } from '@edusaas/config';
import type { AlertChannel, AudienceKind } from '@edusaas/db';
import { type Audience, creditCost } from '@edusaas/domain';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../authz/authorization.service';
import { RequirePermission } from '../authz/decorators';
import { badRequest, conflict, forbidden, notFound } from '../common/errors';
import {
  Ctx,
  requireMember,
  requireSession,
  requireTenant,
  type RequestContext,
} from '../common/request-context';
import { parse, uuid } from '../common/validation';
import { NotificationsService } from '../notifications/notifications.service';
import { render } from '../notifications/templates';
import { PeopleService } from '../people/people.service';
import type { GroupTree } from '../org/group-tree';
import { TenantDb, type TenantTrx } from '../tenancy/tenant-db.service';
import { AudienceService, type Place, type Recipient } from './audience.service';
import { audienceSchema, channelSchema, clip, displayName, placeSchema } from './comms-common';
import { CreditsService } from './credits.service';
import { UploadsService } from './uploads';

const VIEW = 'notices.view';
const POST = 'notices.post';

const noticeBody = z.object({
  kind: z.enum(['notice', 'post']).default('notice'),
  ...placeSchema,
  audience: audienceSchema,
  title: z.string().trim().min(1).max(200).optional(),
  body: z.string().trim().min(1).max(5000),
  pinned: z.boolean().default(false),
  channels: z.array(channelSchema).max(5).default(['in_app', 'push']),
  fileId: uuid.optional(),
});

type NoticeRow = {
  id: string;
  kind: 'notice' | 'post';
  branch_id: string | null;
  group_id: string | null;
  audience: AudienceKind[];
  title: string | null;
  body: string;
  file_id: string | null;
  pinned: boolean;
  channels: AlertChannel[];
  status: 'published' | 'withdrawn' | 'hidden';
  recipients: number;
  author_user_id: string;
  author_name: string;
  published_at: Date;
};

/**
 * Notices and class posts (ADR 0011 §1, §2). Readers see what their grants and
 * audience kinds reach; posting needs `notices.post` over the place. SMS and
 * WhatsApp, which cost credits, need posting rights over the whole branch, so a
 * class-level poster (a Class Representative) cannot spend them.
 */
@Controller('v1')
export class NoticesController {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly people: PeopleService,
    private readonly audience: AudienceService,
    private readonly notifications: NotificationsService,
    private readonly credits: CreditsService,
    private readonly uploads: UploadsService,
  ) {
    uploads.register('notice', async (ctx, trx, ownerId) => {
      const n = await this.load(trx, ownerId);
      if (!n) return false;
      const tree = await this.people.tree(ctx, trx);
      return this.visible(ctx, tree, n);
    });
  }

  private load(trx: TenantTrx, id: string) {
    return trx
      .selectFrom('app.notice')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst() as Promise<(NoticeRow & { tenant_id: string }) | undefined>;
  }

  private place(n: Pick<NoticeRow, 'branch_id' | 'group_id'>): Place {
    return { branchId: n.branch_id, groupId: n.group_id };
  }

  private visible(ctx: RequestContext, tree: GroupTree, n: NoticeRow) {
    if (n.status !== 'published') return this.canManage(ctx, tree, n);
    return this.audience.canSee(
      ctx,
      tree,
      { ...this.place(n), audience: n.audience as Audience[] },
      VIEW,
      POST,
    );
  }

  private canManage(ctx: RequestContext, tree: GroupTree, n: NoticeRow) {
    return (
      n.author_user_id === requireSession(ctx).userId ||
      this.audience.canPost(ctx, tree, this.place(n), POST) ||
      this.canModerate(ctx, tree, n)
    );
  }

  /** Class posts are looked after by the Class Teacher and by moderators. */
  private canModerate(ctx: RequestContext, tree: GroupTree, n: NoticeRow) {
    if (n.kind !== 'post' || !n.group_id) return false;
    const target = this.audience.postTarget(tree, this.place(n));
    return (
      this.authz.can(ctx, 'delegations.manage', target) ||
      this.authz.can(ctx, 'messages.moderate', target)
    );
  }

  private view(
    ctx: RequestContext,
    tree: GroupTree,
    n: NoticeRow,
    placeName: string,
    read: boolean,
    readCount: number | null,
    file: { id: string; filename: string; contentType: string; size: number } | null,
  ) {
    const manage = this.canManage(ctx, tree, n);
    return {
      id: n.id,
      kind: n.kind,
      branchId: n.branch_id,
      groupId: n.group_id,
      place: placeName,
      audience: n.audience,
      title: n.title,
      body: n.body,
      pinned: n.pinned,
      channels: n.channels,
      status: n.status,
      author: n.author_name,
      publishedAt: n.published_at,
      read,
      file,
      canManage: manage,
      canHide: this.canModerate(ctx, tree, n),
      ...(manage ? { recipients: n.recipients, readCount } : {}),
    };
  }

  // ------------------------------------------------------------------ reading

  @Get('notices')
  @RequirePermission(VIEW)
  async list(@Query() query: unknown, @Ctx() ctx: RequestContext) {
    const q = parse(
      z.object({
        kind: z.enum(['notice', 'post']).default('notice'),
        groupId: uuid.optional(),
        unread: z.enum(['true', 'false']).optional(),
      }),
      query,
    );
    const me = requireMember(ctx).membershipId;
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      let rq = trx
        .selectFrom('app.notice')
        .selectAll()
        .where('kind', '=', q.kind)
        .where('status', '=', 'published')
        .orderBy('pinned', 'desc')
        .orderBy('published_at', 'desc')
        .limit(300);
      if (q.groupId) rq = rq.where('group_id', '=', q.groupId);
      const rows = (await rq.execute()) as NoticeRow[];
      const mine = rows.filter((n) => this.visible(ctx, tree, n));
      const ids = mine.map((n) => n.id);
      const reads = new Set(
        ids.length
          ? (
              await trx
                .selectFrom('app.notice_read')
                .select('notice_id')
                .where('membership_id', '=', me)
                .where('notice_id', 'in', ids)
                .execute()
            ).map((r) => r.notice_id)
          : [],
      );
      const shown = (q.unread === 'true' ? mine.filter((n) => !reads.has(n.id)) : mine).slice(
        0,
        100,
      );
      const counts = await this.readCounts(
        trx,
        shown.filter((n) => this.canManage(ctx, tree, n)).map((n) => n.id),
      );
      const files = await this.uploads.describe(
        trx,
        shown.map((n) => n.file_id),
      );
      const names = new Map<string, string>();
      for (const n of shown) {
        const key = `${n.branch_id}:${n.group_id}`;
        if (!names.has(key))
          names.set(key, await this.audience.placeName(trx, tree, this.place(n)));
      }
      return {
        unread: mine.filter((n) => !reads.has(n.id)).length,
        notices: shown.map((n) =>
          this.view(
            ctx,
            tree,
            n,
            names.get(`${n.branch_id}:${n.group_id}`)!,
            reads.has(n.id),
            counts.get(n.id) ?? 0,
            n.file_id ? (files.get(n.file_id) ?? null) : null,
          ),
        ),
      };
    });
  }

  private async readCounts(trx: TenantTrx, ids: string[]) {
    if (!ids.length) return new Map<string, number>();
    const rows = await trx
      .selectFrom('app.notice_read')
      .select(['notice_id', sql<string>`count(*)`.as('n')])
      .where('notice_id', 'in', ids)
      .groupBy('notice_id')
      .execute();
    return new Map(rows.map((r) => [r.notice_id, Number(r.n)]));
  }

  @Get('notices/:noticeId')
  @RequirePermission(VIEW)
  async get(@Param('noticeId') noticeId: string, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, noticeId);
    const me = requireMember(ctx).membershipId;
    return this.db.run(ctx, async (trx) => {
      const n = await this.load(trx, id);
      const tree = await this.people.tree(ctx, trx);
      if (!n || !this.visible(ctx, tree, n)) throw notFound('Notice');
      const read = !!(await trx
        .selectFrom('app.notice_read')
        .select('notice_id')
        .where('notice_id', '=', id)
        .where('membership_id', '=', me)
        .executeTakeFirst());
      const counts = await this.readCounts(trx, [id]);
      const files = await this.uploads.describe(trx, [n.file_id]);
      return this.view(
        ctx,
        tree,
        n,
        await this.audience.placeName(trx, tree, this.place(n)),
        read,
        counts.get(id) ?? 0,
        n.file_id ? (files.get(n.file_id) ?? null) : null,
      );
    });
  }

  @Post('notices/:noticeId/read')
  @HttpCode(204)
  @RequirePermission(VIEW)
  async read(@Param('noticeId') noticeId: string, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, noticeId);
    const tenantId = requireTenant(ctx).tenantId;
    const me = requireMember(ctx).membershipId;
    await this.db.run(ctx, async (trx) => {
      const n = await this.load(trx, id);
      const tree = await this.people.tree(ctx, trx);
      if (!n || !this.visible(ctx, tree, n)) throw notFound('Notice');
      await trx
        .insertInto('app.notice_read')
        .values({ tenant_id: tenantId, notice_id: id, membership_id: me, read_at: new Date() })
        .onConflict((oc) => oc.columns(['tenant_id', 'notice_id', 'membership_id']).doNothing())
        .execute();
    });
  }

  // ------------------------------------------------------------------ posting

  /** Who a notice would reach and what paid channels would cost, before posting. */
  @Post('notices/preview')
  @HttpCode(200)
  @RequirePermission(POST)
  async preview(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(noticeBody, body);
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const place = this.audience.resolvePlace(tree, {
        branchId: b.branchId ?? null,
        groupId: b.groupId ?? null,
      });
      this.audience.assertCanPost(ctx, tree, place, POST);
      const people = await this.audience.recipients(trx, tree, place, b.audience as Audience[]);
      const phones = await this.phoneCount(trx, people);
      const params = this.params(ctx, b.title ?? '', b.body, 'x', 'x');
      const sms = creditCost('sms', render('notice', params).sms);
      const balances = await this.credits.balances(trx);
      return {
        place: await this.audience.placeName(trx, tree, place),
        staff: people.filter((p) => p.kind === 'staff').length,
        students: people.filter((p) => p.kind === 'students').length,
        parents: people.filter((p) => p.kind === 'parents').length,
        withPhone: phones,
        smsCreditsPerMessage: sms,
        smsCredits: phones * sms,
        whatsappCredits: phones,
        balances,
        paidChannelsAllowed: this.paidAllowed(ctx, place),
      };
    });
  }

  private async phoneCount(trx: TenantTrx, people: Recipient[]): Promise<number> {
    const guardianIds = people.filter((p) => p.guardianId).map((p) => p.guardianId!);
    const memberIds = people
      .filter((p) => !p.guardianId && p.membershipId)
      .map((p) => p.membershipId!);
    let n = 0;
    for (let i = 0; i < guardianIds.length; i += 1000) {
      const r = await trx
        .selectFrom('app.guardian')
        .select(sql<string>`count(*)`.as('n'))
        .where('id', 'in', guardianIds.slice(i, i + 1000))
        .where('phone', 'is not', null)
        .executeTakeFirstOrThrow();
      n += Number(r.n);
    }
    for (let i = 0; i < memberIds.length; i += 1000) {
      const r = await trx
        .selectFrom('app.membership as m')
        .innerJoin('identity.user_account as u', 'u.id', 'm.user_id')
        .select(sql<string>`count(*)`.as('n'))
        .where('m.id', 'in', memberIds.slice(i, i + 1000))
        .where('u.phone', 'is not', null)
        .executeTakeFirstOrThrow();
      n += Number(r.n);
    }
    return n;
  }

  private paidAllowed(ctx: RequestContext, place: Place) {
    return (
      this.authz.can(ctx, POST, {
        branchId: place.branchId,
        studentId: '00000000-0000-0000-0000-000000000000',
      }) || this.authz.can(ctx, POST, { studentId: '00000000-0000-0000-0000-000000000000' })
    );
  }

  private params(ctx: RequestContext, title: string, body: string, author: string, id: string) {
    return {
      organisation: requireTenant(ctx).name,
      title,
      body: clip(body, 1500),
      author,
      noticeId: id,
    };
  }

  @Post('notices')
  @RequirePermission(POST)
  async create(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(noticeBody, body);
    const tenant = requireTenant(ctx);
    const userId = requireSession(ctx).userId;
    const me = requireMember(ctx).membershipId;
    if (b.kind === 'notice' && !b.title)
      throw badRequest('title_required', 'Give the notice a title');
    if (b.kind === 'post' && !b.groupId)
      throw badRequest('group_required', 'Posts belong to a class');
    if (b.kind === 'post' && b.body.length > 1000)
      throw badRequest('too_long', 'Posts can be up to 1,000 characters');
    const out = await this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const place = this.audience.resolvePlace(tree, {
        branchId: b.branchId ?? null,
        groupId: b.groupId ?? null,
      });
      this.audience.assertCanPost(ctx, tree, place, POST);
      let channels: AlertChannel[] = [...new Set<AlertChannel>(['in_app', ...b.channels])];
      if (b.kind === 'post') {
        const feed = await trx
          .selectFrom('app.class_feed')
          .select('group_id')
          .where('group_id', '=', place.groupId!)
          .executeTakeFirst();
        if (!feed) throw conflict('feed_off', 'Posts are switched off for this class');
        channels = ['in_app', 'push'];
      }
      if (
        (channels.includes('sms') || channels.includes('whatsapp')) &&
        !this.paidAllowed(ctx, place)
      )
        throw forbidden('SMS and WhatsApp notices need posting rights over the whole branch');
      const name = await displayName(trx, userId);
      const row = await trx
        .insertInto('app.notice')
        .values({
          tenant_id: tenant.tenantId,
          kind: b.kind,
          branch_id: place.branchId,
          group_id: place.groupId,
          audience: b.kind === 'post' ? [] : (b.audience as AudienceKind[]),
          title: b.kind === 'post' ? null : b.title!,
          body: b.body,
          pinned: b.kind === 'notice' && b.pinned,
          channels,
          author_membership_id: me,
          author_user_id: userId,
          author_name: name,
          published_at: new Date(),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      if (b.fileId) {
        if (b.kind === 'post') throw badRequest('no_attachments', 'Posts cannot carry files');
        await this.uploads.attach(ctx, trx, 'notice', row.id, [b.fileId]);
        await trx
          .updateTable('app.notice')
          .set({ file_id: b.fileId })
          .where('id', '=', row.id)
          .execute();
      }
      const people = (
        await this.audience.recipients(
          trx,
          tree,
          place,
          b.kind === 'post' ? [] : (b.audience as Audience[]),
        )
      ).filter((p) => p.membershipId !== me);
      const groupName = place.groupId ? tree.displayName(place.groupId) : '';
      const queued = await this.notifications.queueForMembers(
        trx,
        tenant.tenantId,
        people.map((p) => ({
          membershipId: p.membershipId,
          guardianId: p.guardianId,
          studentId: p.studentId,
          kind: b.kind === 'post' ? ('class_post' as const) : ('notice' as const),
          params:
            b.kind === 'post'
              ? { author: name, group: groupName, groupId: place.groupId! }
              : this.params(ctx, b.title!, b.body, name, row.id),
          dedupeKey: `notice:${row.id}`,
          // Students without accounts and parents without accounts get paid channels only.
          channels: channels.filter((c) => c !== 'email' || b.kind === 'notice'),
        })),
      );
      const reached = new Set(people.map((p) => p.membershipId ?? p.guardianId)).size;
      await trx
        .updateTable('app.notice')
        .set({ recipients: reached })
        .where('id', '=', row.id)
        .execute();
      await this.audit.record(
        trx,
        ctx,
        b.kind === 'post' ? 'class_post.created' : 'notice.posted',
        { type: 'notice', id: row.id },
        { branchId: place.branchId, groupId: place.groupId, channels, recipients: reached },
      );
      return { id: row.id, recipients: reached, queued };
    });
    this.notifications.kick(tenant.tenantId);
    return out;
  }

  @Post('notices/:noticeId/withdraw')
  @HttpCode(200)
  @RequirePermission(VIEW)
  async withdraw(@Param('noticeId') noticeId: string, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, noticeId);
    return this.db.run(ctx, async (trx) => {
      const n = await this.load(trx, id);
      const tree = await this.people.tree(ctx, trx);
      if (!n || !this.visible(ctx, tree, n)) throw notFound('Notice');
      if (
        n.author_user_id !== requireSession(ctx).userId &&
        !this.audience.canPost(ctx, tree, this.place(n), POST)
      )
        throw forbidden();
      if (n.status !== 'published') return { status: n.status };
      await trx
        .updateTable('app.notice')
        .set({
          status: 'withdrawn',
          withdrawn_at: new Date(),
          withdrawn_by_user_id: requireSession(ctx).userId,
        })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, 'notice.withdrawn', { type: 'notice', id });
      return { status: 'withdrawn' };
    });
  }

  @Post('notices/:noticeId/hide')
  @HttpCode(200)
  @RequirePermission(VIEW)
  async hide(
    @Param('noticeId') noticeId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, noticeId);
    const b = parse(z.object({ reason: z.string().trim().min(3).max(300) }), body);
    return this.db.run(ctx, async (trx) => {
      const n = await this.load(trx, id);
      const tree = await this.people.tree(ctx, trx);
      if (!n || !this.visible(ctx, tree, n)) throw notFound('Notice');
      if (!this.canModerate(ctx, tree, n)) throw forbidden();
      await trx
        .updateTable('app.notice')
        .set({
          status: 'hidden',
          hidden_reason: b.reason,
          withdrawn_at: new Date(),
          withdrawn_by_user_id: requireSession(ctx).userId,
        })
        .where('id', '=', id)
        .execute();
      await this.audit.record(
        trx,
        ctx,
        'class_post.hidden',
        { type: 'notice', id },
        { reason: b.reason },
      );
      return { status: 'hidden' };
    });
  }

  // ------------------------------------------------------------------ class feeds

  @Get('class-feeds/:groupId')
  @RequirePermission(VIEW)
  async feed(@Param('groupId') groupId: string, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, groupId);
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      if (!tree.get(id)) throw notFound('Class');
      const place = { branchId: tree.get(id)!.branch_id, groupId: id };
      if (!this.audience.canSee(ctx, tree, { ...place, audience: [] }, VIEW, POST))
        throw notFound('Class');
      const on = await trx
        .selectFrom('app.class_feed')
        .select('enabled_at')
        .where('group_id', '=', id)
        .executeTakeFirst();
      const target = this.audience.postTarget(tree, place);
      return {
        groupId: id,
        name: tree.displayName(id),
        enabled: !!on,
        canToggle: this.authz.can(ctx, 'delegations.manage', target),
        canPost: !!on && this.authz.can(ctx, POST, target),
      };
    });
  }

  @Put('class-feeds/:groupId')
  @RequirePermission('delegations.manage')
  async toggle(
    @Param('groupId') groupId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, groupId);
    const b = parse(z.object({ enabled: z.boolean() }), body);
    const tenantId = requireTenant(ctx).tenantId;
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const g = tree.get(id);
      if (!g) throw notFound('Class');
      this.authz.authorize(
        ctx,
        'delegations.manage',
        this.audience.postTarget(tree, { branchId: g.branch_id, groupId: id }),
      );
      if (b.enabled)
        await trx
          .insertInto('app.class_feed')
          .values({
            tenant_id: tenantId,
            group_id: id,
            enabled_by_user_id: requireSession(ctx).userId,
            enabled_at: new Date(),
          })
          .onConflict((oc) => oc.columns(['tenant_id', 'group_id']).doNothing())
          .execute();
      else await trx.deleteFrom('app.class_feed').where('group_id', '=', id).execute();
      await this.audit.record(trx, ctx, b.enabled ? 'class_feed.enabled' : 'class_feed.disabled', {
        type: 'group',
        id,
      });
      return { groupId: id, enabled: b.enabled };
    });
  }
}

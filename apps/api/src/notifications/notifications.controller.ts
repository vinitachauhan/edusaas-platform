import { Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { notFound } from '../common/errors';
import { Ctx, requireMember, type RequestContext } from '../common/request-context';
import { parse, uuid } from '../common/validation';
import { TenantDb } from '../tenancy/tenant-db.service';
import { render, TEMPLATES, type Template } from './templates';

/** Link, title and text for a row, from its stored link and its template. */
const describe = (kind: string, params: unknown, stored: string | null) => {
  if (!(TEMPLATES as readonly string[]).includes(kind))
    return { link: stored, title: null, text: null };
  try {
    const r = render(kind as Template, (params ?? {}) as Record<string, string>);
    return { link: stored ?? (r.link || null), title: r.push.title, text: r.text };
  } catch {
    return { link: stored, title: null, text: null };
  }
};

/**
 * The signed-in person's in-app notifications (ADR 0008 §9). No permission beyond
 * membership: a row is only ever shown to the membership it was written for.
 */
@Controller('v1/notifications')
export class NotificationsController {
  constructor(private readonly db: TenantDb) {}

  @Get('mine')
  async mine(@Ctx() ctx: RequestContext) {
    const me = requireMember(ctx).membershipId;
    return this.db.run(ctx, async (trx) => {
      const rows = await trx
        .selectFrom('app.notification')
        .select(['id', 'kind', 'params', 'student_id', 'created_at', 'read_at', 'link'])
        .where('membership_id', '=', me)
        .where('channel', '=', 'in_app')
        .orderBy('created_at', 'desc')
        .limit(50)
        .execute();
      return {
        unread: rows.filter((r) => !r.read_at).length,
        notifications: rows.map((r) => ({
          id: r.id,
          kind: r.kind,
          params: r.params,
          studentId: r.student_id,
          at: r.created_at,
          read: !!r.read_at,
          ...describe(r.kind, r.params, r.link),
        })),
      };
    });
  }

  @Post('read-all')
  @HttpCode(204)
  async readAll(@Ctx() ctx: RequestContext) {
    const me = requireMember(ctx).membershipId;
    await this.db.run(ctx, (trx) =>
      trx
        .updateTable('app.notification')
        .set({ read_at: new Date() })
        .where('membership_id', '=', me)
        .where('channel', '=', 'in_app')
        .where('read_at', 'is', null)
        .execute(),
    );
  }

  @Post(':notificationId/read')
  @HttpCode(204)
  async read(@Param('notificationId') id: string, @Ctx() ctx: RequestContext) {
    const nid = parse(uuid, id);
    const me = requireMember(ctx).membershipId;
    await this.db.run(ctx, async (trx) => {
      const r = await trx
        .updateTable('app.notification')
        .set({ read_at: new Date() })
        .where('id', '=', nid)
        .where('membership_id', '=', me)
        .where('read_at', 'is', null)
        .executeTakeFirst();
      if (!r.numUpdatedRows) {
        const exists = await trx
          .selectFrom('app.notification')
          .select('id')
          .where('id', '=', nid)
          .where('membership_id', '=', me)
          .executeTakeFirst();
        if (!exists) throw notFound('Notification');
      }
    });
  }
}

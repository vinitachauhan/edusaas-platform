import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { z } from '@edusaas/config';
import { badRequest, notFound, parse, uuid } from '@edusaas/http';
import { Internal } from '../infra/decorators';
import { AnnouncementsService } from './announcements.service';
import { DataRequestsService } from './data-requests.service';
import { KbService } from './kb.service';
import { TenantInfoService } from './tenant-info.service';
import { TicketsService } from './tickets.service';

const text = (max: number) => z.string().trim().min(1).max(max);
const slug = z
  .string()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
  .max(120);
const attachment = z.object({
  region: z.enum(['in', 'us']),
  key: z.string().min(1).max(500),
  name: z.string().min(1).max(200),
  size: z
    .number()
    .int()
    .min(0)
    .max(25 * 1024 * 1024),
  contentType: z.string().max(100),
});
const viewer = z.object({
  userId: uuid,
  all: z.enum(['true', 'false']).transform((v) => v === 'true'),
});
const actor = z.object({ userId: uuid, name: text(200) });

/**
 * Regional APIs → support (ADR 0006 §2, §7, §8, §10). The region authenticates the user
 * and checks `support.contact` / `data.export` / owner status, then calls here with the
 * tenant id from the session; `all` is true for owners, who see the tenant's requests.
 */
@Internal()
@Controller('internal/v1/support/tenants/:tenantId')
export class SupportInternalController {
  constructor(
    private readonly tickets: TicketsService,
    private readonly info: TenantInfoService,
    private readonly kb: KbService,
    private readonly announcements: AnnouncementsService,
    private readonly requests: DataRequestsService,
  ) {}

  @Get('tickets')
  list(@Param('tenantId') tenantId: string, @Query() q: unknown) {
    const v = parse(viewer, q);
    return this.tickets.tenantList(parse(uuid, tenantId), v.userId, v.all);
  }

  @Post('tickets')
  async create(@Param('tenantId') tenantId: string, @Body() body: unknown) {
    const b = parse(
      z.object({
        requester: z.object({
          personId: uuid,
          userId: uuid,
          name: text(200),
          email: z.string().email().max(254).nullable(),
          phone: z.string().max(20).nullable(),
          roles: z.array(z.string().max(50)).max(20),
        }),
        subject: text(200),
        body: text(20_000),
        category: z.enum([
          'how_to',
          'account',
          'billing',
          'configuration',
          'data_fix',
          'bug',
          'other',
        ]),
        priority: z.enum(['P2', 'P3', 'P4']).optional(),
        attachments: z.array(attachment).max(5).default([]),
      }),
      body,
    );
    const id = parse(uuid, tenantId);
    const tenant = await this.info.snapshot(id);
    if (!tenant) throw notFound('Organisation');
    if (
      b.attachments.some((a) => a.region !== tenant.region || !a.key.startsWith(`support/${id}/`))
    )
      throw badRequest(
        'invalid_attachment',
        'Attachments must be uploaded to this organisation first',
      );
    const t = await this.tickets.create({ tenant, channel: 'in_app', ...b });
    return this.tickets.tenantGet(id, b.requester.userId, false, t.id);
  }

  @Get('tickets/:id')
  get(@Param('tenantId') tenantId: string, @Param('id') id: string, @Query() q: unknown) {
    const v = parse(viewer, q);
    return this.tickets.tenantGet(parse(uuid, tenantId), v.userId, v.all, parse(uuid, id));
  }

  @Post('tickets/:id/messages')
  @HttpCode(200)
  async message(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const b = parse(
      z.object({
        userId: uuid,
        all: z.boolean(),
        body: text(20_000),
        attachments: z.array(attachment).max(5).default([]),
      }),
      body,
    );
    const tid = parse(uuid, tenantId);
    const t = await this.tickets.assertTenantTicket(tid, b.userId, b.all, parse(uuid, id));
    if (b.attachments.some((a) => !a.key.startsWith(`support/${tid}/`)))
      throw badRequest(
        'invalid_attachment',
        'Attachments must be uploaded to this organisation first',
      );
    const after = await this.tickets.requesterMessage(t.id, {
      body: b.body,
      channel: 'in_app',
      attachments: b.attachments,
    });
    // A message on a closed ticket opens a linked new one; show whichever now holds it.
    return this.tickets.tenantGet(tid, b.userId, true, after.id);
  }

  @Post('tickets/:id/rate')
  @HttpCode(200)
  async rate(@Param('tenantId') tenantId: string, @Param('id') id: string, @Body() body: unknown) {
    const b = parse(
      z.object({
        userId: uuid,
        score: z.number().int().min(1).max(5),
        comment: z.string().trim().max(2000).nullable().default(null),
      }),
      body,
    );
    const tid = parse(uuid, tenantId);
    const t = await this.tickets.assertTenantTicket(tid, b.userId, false, parse(uuid, id));
    await this.tickets.rate(t.id, { userId: b.userId }, b.score, b.comment);
    return this.tickets.tenantGet(tid, b.userId, false, t.id);
  }

  /** Attachment keys a tenant user may download: only from tickets they can see. */
  @Post('tickets/:id/attachments/check')
  @HttpCode(200)
  async attachment(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const b = parse(z.object({ userId: uuid, all: z.boolean(), key: z.string().max(500) }), body);
    const t = await this.tickets.assertTenantTicket(
      parse(uuid, tenantId),
      b.userId,
      b.all,
      parse(uuid, id),
    );
    const a = await this.tickets.attachment(t.id, b.key);
    return { key: a.key, name: a.name, contentType: a.contentType };
  }

  // ---------------------------------------------------------------- help articles (tenant audience)

  @Get('kb/search')
  search(@Query() q: unknown) {
    const s = parse(
      z.object({
        q: z.string().trim().max(200).optional(),
        category: z.string().max(40).optional(),
        limit: z.coerce.number().int().min(1).max(50).default(20),
      }),
      q,
    );
    return this.kb.search('tenant', s.q, s.category, s.limit);
  }

  @Get('kb/categories')
  categories() {
    return this.kb.categories('tenant');
  }

  @Get('kb/articles/:slug')
  read(@Param('slug') s: string) {
    return this.kb.read('tenant', parse(slug, s));
  }

  @Post('kb/articles/:slug/feedback')
  @HttpCode(204)
  async feedback(@Param('slug') s: string, @Body() body: unknown) {
    await this.kb.feedback(
      'tenant',
      parse(slug, s),
      parse(z.object({ helpful: z.boolean() }), body).helpful,
    );
  }

  // ---------------------------------------------------------------- announcements

  @Get('announcements')
  live(@Param('tenantId') tenantId: string) {
    return this.announcements.liveFor(parse(uuid, tenantId));
  }

  // ---------------------------------------------------------------- data export and deletion (owners)

  @Get('data-requests')
  dataRequests(@Param('tenantId') tenantId: string) {
    return this.requests.forTenant(parse(uuid, tenantId));
  }

  @Post('data-requests/export')
  exportTenant(@Param('tenantId') tenantId: string, @Body() body: unknown) {
    return this.requests.requestExport(parse(uuid, tenantId), { user: parse(actor, body) });
  }

  @Post('data-requests/deletion')
  deletion(@Param('tenantId') tenantId: string, @Body() body: unknown) {
    const b = parse(actor.extend({ confirmSubdomain: z.string().trim().min(1).max(63) }), body);
    return this.requests.requestDeletion(
      parse(uuid, tenantId),
      { user: { userId: b.userId, name: b.name } },
      b.confirmSubdomain,
    );
  }

  @Post('data-requests/:id/confirm')
  @HttpCode(200)
  confirm(@Param('tenantId') tenantId: string, @Param('id') id: string, @Body() body: unknown) {
    const b = parse(actor.extend({ subdomain: z.string().trim().min(1).max(63) }), body);
    return this.requests.confirmDeletion(
      parse(uuid, tenantId),
      parse(uuid, id),
      { userId: b.userId, name: b.name },
      b.subdomain,
    );
  }

  @Post('data-requests/:id/cancel')
  @HttpCode(200)
  cancel(@Param('tenantId') tenantId: string, @Param('id') id: string, @Body() body: unknown) {
    return this.requests.cancel(
      { user: parse(actor, body) },
      parse(uuid, id),
      parse(uuid, tenantId),
    );
  }

  // ---------------------------------------------------------------- region callbacks

  /** The region's data job finished (or failed). */
  @Post('data-requests/:id/job')
  @HttpCode(200)
  jobFinished(@Param('tenantId') tenantId: string, @Param('id') id: string, @Body() body: unknown) {
    const b = parse(
      z.object({
        jobId: uuid,
        status: z.enum(['succeeded', 'failed', 'cancelled']),
        file: z
          .object({
            key: z.string().max(500),
            size: z.number().int().min(0),
            sha256: z.string().regex(/^[a-f0-9]{64}$/),
            expiresAt: z.string().datetime(),
          })
          .nullable()
          .default(null),
        error: z.string().max(2000).nullable().default(null),
        result: z.record(z.string(), z.unknown()).nullable().default(null),
      }),
      body,
    );
    return this.requests.jobFinished(parse(uuid, tenantId), parse(uuid, id), b);
  }

  /** A forwarded DPDP request changed state in the tenant's queue. */
  @Post('data-requests/:id/privacy')
  @HttpCode(200)
  privacyUpdated(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const b = parse(z.object({ status: z.enum(['in_progress', 'completed', 'rejected']) }), body);
    return this.requests.privacyUpdated(parse(uuid, tenantId), parse(uuid, id), b.status);
  }
}

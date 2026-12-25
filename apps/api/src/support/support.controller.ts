import { randomUUID } from 'node:crypto';
import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { z } from '@edusaas/config';
import { AuditService } from '../audit/audit.service';
import { NotDuringImpersonation, RequirePermission } from '../authz/decorators';
import { AppError, badRequest } from '../common/errors';
import {
  Ctx,
  requireMember,
  requireSession,
  requireTenant,
  type RequestContext,
} from '../common/request-context';
import { parse, uuid } from '../common/validation';
import { API_ENV, type ApiEnv } from '../env';
import { CONTROL_PLANE, type ControlPlaneClient } from '../infra/control-plane.client';
import { type ObjectStorage, STORAGE } from '../infra/storage';
import { TenantDb } from '../tenancy/tenant-db.service';
import { isOwner } from './people';

const CONTACT = 'support.contact';
const MAX_ATTACHMENT = 10 * 1024 * 1024;
const ALLOWED_TYPES =
  /^(image\/(png|jpeg|gif|webp)|application\/pdf|text\/(plain|csv)|application\/vnd\.openxmlformats-officedocument\.(spreadsheetml\.sheet|wordprocessingml\.document)|application\/vnd\.ms-excel|application\/msword)$/;

const text = (max: number) => z.string().trim().min(1).max(max);
const attachment = z.object({
  key: z.string().max(500),
  name: z.string().min(1).max(200),
  size: z.number().int().min(0).max(MAX_ATTACHMENT),
  contentType: z.string().regex(ALLOWED_TYPES),
});
const slug = z
  .string()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
  .max(120);

const safeName = (name: string) =>
  name
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^[._-]+/, '')
    .slice(0, 100) || 'file';

/**
 * Help from inside the app (ADR 0006 §2): help requests to EduSaaS support, help articles
 * and platform banners. Tickets live in the control plane; this region checks the caller
 * and forwards with the tenant and user it resolved. Attachments stay in this region.
 */
@Controller('v1')
export class SupportController {
  /** Banners per tenant for 60 s: every page load asks. */
  private readonly banners = new Map<string, { at: number; value: unknown }>();

  constructor(
    @Inject(CONTROL_PLANE) private readonly controlPlane: ControlPlaneClient,
    @Inject(STORAGE) private readonly storage: ObjectStorage,
    @Inject(API_ENV) private readonly env: ApiEnv,
    private readonly db: TenantDb,
    private readonly audit: AuditService,
  ) {}

  private forward<T = unknown>(
    ctx: RequestContext,
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
  ) {
    return this.controlPlane.support<T>(requireTenant(ctx).tenantId, method, path, body);
  }

  /** Owners see every request from their organisation; others see their own. */
  private async viewer(ctx: RequestContext) {
    const all = await this.db.run(ctx, (trx) => isOwner(trx, requireMember(ctx).membershipId));
    return { userId: requireSession(ctx).userId, all };
  }

  @Get('support/tickets')
  @RequirePermission(CONTACT)
  async list(@Ctx() ctx: RequestContext) {
    const v = await this.viewer(ctx);
    return this.forward(ctx, 'GET', `/tickets?userId=${v.userId}&all=${v.all}`);
  }

  @Post('support/tickets')
  @RequirePermission(CONTACT)
  async create(@Ctx() ctx: RequestContext, @Body() body: unknown) {
    const b = parse(
      z.object({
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
    const tenant = requireTenant(ctx);
    const session = requireSession(ctx);
    await this.checkAttachments(tenant.tenantId, b.attachments);
    const requester = await this.db.run(ctx, async (trx) => {
      const u = await trx
        .selectFrom('identity.user_account')
        .select(['person_id', 'display_name', 'email', 'phone'])
        .where('id', '=', session.userId)
        .executeTakeFirstOrThrow();
      const roles = await trx
        .selectFrom('app.role_assignment as a')
        .innerJoin('app.role as r', 'r.id', 'a.role_id')
        .select('r.name')
        .distinct()
        .where('a.membership_id', '=', requireMember(ctx).membershipId)
        .execute();
      return {
        personId: u.person_id,
        userId: session.userId,
        name: u.display_name,
        email: u.email,
        phone: u.phone,
        roles: roles.map((r) => r.name),
      };
    });
    const t = await this.forward<{ id: string; number: string }>(ctx, 'POST', '/tickets', {
      ...b,
      requester,
      attachments: b.attachments.map((a) => ({ ...a, region: this.env.REGION })),
    });
    await this.db.run(ctx, (trx) =>
      this.audit.record(
        trx,
        ctx,
        'support.request_created',
        { type: 'support_ticket', id: t.id },
        { number: t.number },
      ),
    );
    return t;
  }

  @Get('support/tickets/:ticketId')
  @RequirePermission(CONTACT)
  async get(@Ctx() ctx: RequestContext, @Param('ticketId') id: string) {
    const v = await this.viewer(ctx);
    return this.forward(ctx, 'GET', `/tickets/${parse(uuid, id)}?userId=${v.userId}&all=${v.all}`);
  }

  @Post('support/tickets/:ticketId/messages')
  @HttpCode(200)
  @RequirePermission(CONTACT)
  async message(@Ctx() ctx: RequestContext, @Param('ticketId') id: string, @Body() body: unknown) {
    const b = parse(
      z.object({ body: text(20_000), attachments: z.array(attachment).max(5).default([]) }),
      body,
    );
    await this.checkAttachments(requireTenant(ctx).tenantId, b.attachments);
    const v = await this.viewer(ctx);
    return this.forward(ctx, 'POST', `/tickets/${parse(uuid, id)}/messages`, {
      userId: v.userId,
      all: v.all,
      body: b.body,
      attachments: b.attachments.map((a) => ({ ...a, region: this.env.REGION })),
    });
  }

  /** Only the person who asked rates the answer, and not while staff act as them. */
  @Post('support/tickets/:ticketId/rate')
  @HttpCode(200)
  @RequirePermission(CONTACT)
  @NotDuringImpersonation()
  rate(@Ctx() ctx: RequestContext, @Param('ticketId') id: string, @Body() body: unknown) {
    const b = parse(
      z.object({
        score: z.number().int().min(1).max(5),
        comment: z.string().trim().max(2000).nullable().default(null),
      }),
      body,
    );
    return this.forward(ctx, 'POST', `/tickets/${parse(uuid, id)}/rate`, {
      userId: requireSession(ctx).userId,
      ...b,
    });
  }

  /**
   * Upload one attachment before sending: the raw file as the body
   * (`Content-Type` its type, `X-File-Name` its name), at most 10 MB.
   */
  @Post('support/attachments')
  @RequirePermission(CONTACT)
  async upload(@Ctx() ctx: RequestContext, @Req() req: Request) {
    const contentType = (req.header('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
    if (!ALLOWED_TYPES.test(contentType))
      throw badRequest('unsupported_type', 'Attach an image, PDF, text, CSV, Word or Excel file');
    const declared = Number(req.header('content-length') ?? 0);
    if (declared > MAX_ATTACHMENT)
      throw new AppError(413, 'too_large', 'Attachments can be up to 10 MB');
    const name = decodeURIComponent(req.header('x-file-name') ?? 'file').slice(0, 200);
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > MAX_ATTACHMENT)
        throw new AppError(413, 'too_large', 'Attachments can be up to 10 MB');
      chunks.push(chunk);
    }
    if (size === 0) throw badRequest('empty_file', 'The file is empty');
    const key = `support/${requireTenant(ctx).tenantId}/${randomUUID()}/${safeName(name)}`;
    await this.storage.put(key, Buffer.concat(chunks), { contentType });
    return { key, name, size, contentType };
  }

  private async checkAttachments(tenantId: string, list: Array<{ key: string; size: number }>) {
    for (const a of list) {
      if (!a.key.startsWith(`support/${tenantId}/`))
        throw badRequest('invalid_attachment', 'Upload attachments first');
      const size = await this.storage.size(a.key);
      if (size === null)
        throw badRequest('invalid_attachment', 'An attachment was not found; upload it again');
    }
  }

  @Get('support/tickets/:ticketId/attachment')
  @RequirePermission(CONTACT)
  async download(
    @Ctx() ctx: RequestContext,
    @Param('ticketId') id: string,
    @Query('key') key: string,
  ) {
    const v = await this.viewer(ctx);
    const a = await this.forward<{ key: string; name: string }>(
      ctx,
      'POST',
      `/tickets/${parse(uuid, id)}/attachments/check`,
      {
        userId: v.userId,
        all: v.all,
        key: parse(z.string().max(500).default(''), key),
      },
    );
    return {
      url: await this.storage.signedUrl(a.key, { expiresInSeconds: 15 * 60, filename: a.name }),
    };
  }

  // ---------------------------------------------------------------- help articles

  @Get('support/kb/search')
  @RequirePermission(CONTACT)
  search(@Ctx() ctx: RequestContext, @Query() q: unknown) {
    const s = parse(
      z.object({
        q: z.string().trim().max(200).optional(),
        category: z.string().max(40).optional(),
      }),
      q,
    );
    const qs = new URLSearchParams();
    if (s.q) qs.set('q', s.q);
    if (s.category) qs.set('category', s.category);
    return this.forward(ctx, 'GET', `/kb/search?${qs}`);
  }

  @Get('support/kb/categories')
  @RequirePermission(CONTACT)
  categories(@Ctx() ctx: RequestContext) {
    return this.forward(ctx, 'GET', '/kb/categories');
  }

  @Get('support/kb/articles/:articleSlug')
  @RequirePermission(CONTACT)
  article(@Ctx() ctx: RequestContext, @Param('articleSlug') s: string) {
    return this.forward(ctx, 'GET', `/kb/articles/${parse(slug, s)}`);
  }

  @Post('support/kb/articles/:articleSlug/feedback')
  @HttpCode(204)
  @RequirePermission(CONTACT)
  async feedback(
    @Ctx() ctx: RequestContext,
    @Param('articleSlug') s: string,
    @Body() body: unknown,
  ) {
    await this.forward(
      ctx,
      'POST',
      `/kb/articles/${parse(slug, s)}/feedback`,
      parse(z.object({ helpful: z.boolean() }), body),
    );
  }

  // ---------------------------------------------------------------- banners

  /** Platform announcements for this organisation; every member sees them. Never fails the page. */
  @Get('announcements')
  async announcements(@Ctx() ctx: RequestContext) {
    const tenantId = requireTenant(ctx).tenantId;
    const hit = this.banners.get(tenantId);
    if (hit && Date.now() - hit.at < 60_000) return hit.value;
    const value = await this.forward(ctx, 'GET', '/announcements').catch(() => hit?.value ?? []);
    this.banners.set(tenantId, { at: Date.now(), value });
    if (this.banners.size > 10_000) this.banners.clear();
    return value;
  }
}

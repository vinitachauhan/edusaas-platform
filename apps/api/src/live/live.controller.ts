import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from '@edusaas/config';
import { boardBatch } from '@edusaas/media';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../authz/authorization.service';
import { Public, RequirePermission } from '../authz/decorators';
import { AppError, forbidden, notFound } from '../common/errors';
import { Ctx, requireTenant, type RequestContext } from '../common/request-context';
import { parse, uuid } from '../common/validation';
import { API_ENV, type ApiEnv } from '../env';
import { type ObjectStorage, STORAGE } from '../infra/storage';
import { TenantDb } from '../tenancy/tenant-db.service';
import { HOST, LiveService, MANAGE } from './live.service';
import { mediaSecret, validMediaFile, verifyMediaToken } from './media-links';
import { RecordingsService } from './recordings.service';

const settingsBody = z.object({
  autoAttendance: z.boolean(),
  minPresencePercent: z.number().int().min(10).max(100),
  lateAfterMinutes: z.number().int().min(0).max(120),
  recordByDefault: z.boolean(),
  audioKbps: z.number().int().min(32).max(48),
});

const qualityBody = z.object({
  joinMs: z.number().int().min(0).max(600_000).nullable().optional(),
  packetLossPct: z.number().min(0).max(100).nullable().optional(),
  bitrateKbps: z.number().int().min(0).max(100_000).nullable().optional(),
  rttMs: z.number().int().min(0).max(60_000).nullable().optional(),
  jitterMs: z.number().int().min(0).max(60_000).nullable().optional(),
});

/** Live classes and recordings (ADR 0012). */
@Controller('v1/live')
export class LiveController {
  constructor(
    private readonly live: LiveService,
    private readonly recordings: RecordingsService,
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
  ) {}

  @Get('today')
  today(@Ctx() ctx: RequestContext) {
    return this.live.today(ctx);
  }

  @Post('sessions')
  @RequirePermission(HOST)
  @HttpCode(200)
  start(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(z.object({ slotId: uuid, record: z.boolean().optional() }), body);
    return this.live.start(ctx, b.slotId, b.record);
  }

  @Post('sessions/:sessionId/join')
  @HttpCode(200)
  join(@Param('sessionId') id: string, @Ctx() ctx: RequestContext) {
    return this.live.join(ctx, parse(uuid, id));
  }

  @Post('sessions/:sessionId/end')
  @RequirePermission(HOST)
  @HttpCode(200)
  end(@Param('sessionId') id: string, @Ctx() ctx: RequestContext) {
    return this.live.end(ctx, parse(uuid, id));
  }

  @Post('sessions/:sessionId/attendance')
  @RequirePermission(HOST)
  @HttpCode(200)
  async attendance(@Param('sessionId') id: string, @Ctx() ctx: RequestContext) {
    return { attendance: await this.live.applyAttendance(ctx, parse(uuid, id)) };
  }

  @Post('sessions/:sessionId/presence')
  @HttpCode(204)
  async presence(
    @Param('sessionId') id: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const b = parse(z.object({ event: z.enum(['joined', 'left']) }), body);
    await this.live.presence(ctx, parse(uuid, id), b.event);
  }

  @Post('sessions/:sessionId/board')
  @RequirePermission(HOST)
  @HttpCode(200)
  board(@Param('sessionId') id: string, @Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(z.object({ events: boardBatch }), body);
    return this.live.addBoard(ctx, parse(uuid, id), b.events);
  }

  @Get('sessions/:sessionId/board')
  boardEvents(
    @Param('sessionId') id: string,
    @Query('after') after: string | undefined,
    @Ctx() ctx: RequestContext,
  ) {
    const a = parse(z.coerce.number().int().min(-1).default(-1), after);
    return this.live.board(ctx, parse(uuid, id), a);
  }

  @Post('sessions/:sessionId/chat')
  @HttpCode(200)
  postChat(@Param('sessionId') id: string, @Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(z.object({ body: z.string().trim().min(1).max(500) }), body);
    return this.live.postChat(ctx, parse(uuid, id), b.body);
  }

  @Get('sessions/:sessionId/chat')
  chat(@Param('sessionId') id: string, @Ctx() ctx: RequestContext) {
    return this.live.chat(ctx, parse(uuid, id));
  }

  @Post('sessions/:sessionId/quality')
  @HttpCode(204)
  async report(@Param('sessionId') id: string, @Body() body: unknown, @Ctx() ctx: RequestContext) {
    await this.recordings.report(ctx, parse(uuid, id), parse(qualityBody, body));
  }

  @Get('sessions/:sessionId/quality')
  sessionQuality(@Param('sessionId') id: string, @Ctx() ctx: RequestContext) {
    return this.recordings.sessionQuality(ctx, parse(uuid, id));
  }

  @Get('quality')
  @RequirePermission(MANAGE)
  quality(@Query('days') days: string | undefined, @Ctx() ctx: RequestContext) {
    return this.recordings.tenantQuality(
      ctx,
      parse(z.coerce.number().int().min(1).max(90).default(30), days),
    );
  }

  @Get('recordings')
  list(@Query('groupId') groupId: string | undefined, @Ctx() ctx: RequestContext) {
    return this.recordings.list(ctx, groupId ? parse(uuid, groupId) : null);
  }

  @Get('sessions/:sessionId/playback')
  playback(@Param('sessionId') id: string, @Ctx() ctx: RequestContext) {
    return this.recordings.playback(ctx, parse(uuid, id));
  }

  @Get('sessions/:sessionId/tracks/:trackId/download')
  download(
    @Param('sessionId') id: string,
    @Param('trackId') trackId: string,
    @Ctx() ctx: RequestContext,
  ) {
    return this.recordings.download(ctx, parse(uuid, id), parse(uuid, trackId));
  }

  @Post('sessions/:sessionId/tracks/:trackId/retry')
  @RequirePermission(MANAGE)
  @HttpCode(200)
  retry(
    @Param('sessionId') id: string,
    @Param('trackId') trackId: string,
    @Ctx() ctx: RequestContext,
  ) {
    return this.recordings.retry(ctx, parse(uuid, id), parse(uuid, trackId));
  }

  @Get('sessions/:sessionId/export')
  exportData(@Param('sessionId') id: string, @Ctx() ctx: RequestContext) {
    return this.recordings.exportData(ctx, parse(uuid, id));
  }

  @Get('storage')
  @RequirePermission(MANAGE)
  storage(@Ctx() ctx: RequestContext) {
    return this.recordings.storageReport(ctx);
  }

  @Get('settings')
  async settings(@Ctx() ctx: RequestContext) {
    this.authz.checkEntitlement(requireTenant(ctx), HOST);
    const s = await this.db.run(ctx, (trx) => this.live.settings(trx));
    return { ...s, canManage: this.authz.can(ctx, MANAGE, {}) };
  }

  /** Organisation-wide settings: live_classes.manage across the organisation. */
  @Put('settings')
  @RequirePermission(MANAGE)
  async saveSettings(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(settingsBody, body);
    if (!this.authz.can(ctx, MANAGE, {})) throw forbidden();
    await this.db.run(ctx, async (trx) => {
      const values = {
        auto_attendance: b.autoAttendance,
        min_presence_percent: b.minPresencePercent,
        late_after_minutes: b.lateAfterMinutes,
        record_by_default: b.recordByDefault,
        audio_kbps: b.audioKbps,
        updated_at: new Date(),
      };
      await trx
        .insertInto('app.live_setting')
        .values({ tenant_id: requireTenant(ctx).tenantId, ...values })
        .onConflict((oc) => oc.column('tenant_id').doUpdateSet(values))
        .execute();
      await this.audit.record(
        trx,
        ctx,
        'live.settings_changed',
        { type: 'live_setting', id: requireTenant(ctx).tenantId },
        b,
      );
    });
    return { ...b, canManage: true };
  }
}

/** The exact bytes of the request: LiveKit signs a hash of the body. */
async function rawBody(req: RawBodyRequest<Request>): Promise<string> {
  if (Buffer.isBuffer(req.rawBody)) return req.rawBody.toString('utf8');
  if (!req.readable) throw new AppError(400, 'no_body', 'Expected the raw webhook body');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req as AsyncIterable<Buffer>) {
    size += c.length;
    if (size > 1024 * 1024) throw new AppError(413, 'too_large', 'Webhook body too large');
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** LiveKit webhooks (ADR 0012 §4): verified before anything is read. */
@Public()
@Controller('v1/live-webhook')
export class LiveWebhookController {
  constructor(private readonly live: LiveService) {}

  @Post()
  @HttpCode(200)
  async receive(@Req() req: RawBodyRequest<Request>) {
    const body = await rawBody(req);
    let event;
    try {
      event = await this.live.gateway.parseWebhook(body, req.header('authorization'));
    } catch {
      throw new AppError(401, 'invalid_signature', 'Webhook signature is invalid');
    }
    return this.live.onEvent(event);
  }
}

/** Playback files: the token opens one track's folder (ADR 0012 §6). */
@Public()
@Controller('v1/live-media')
export class LiveMediaController {
  private readonly secret: Buffer;

  constructor(
    @Inject(STORAGE) private readonly storage: ObjectStorage,
    @Inject(API_ENV) env: ApiEnv,
  ) {
    this.secret = mediaSecret(env);
  }

  @Get(':token/:file')
  async file(@Param('token') token: string, @Param('file') file: string, @Res() res: Response) {
    const prefix = verifyMediaToken(this.secret, token);
    if (!prefix)
      throw new AppError(403, 'invalid_link', 'This playback link is invalid or has expired');
    if (!validMediaFile(file)) throw notFound('File');
    const url = await this.storage.signedUrl(`${prefix}${file}`, {
      expiresInSeconds: 300,
      filename: file,
    });
    res.setHeader('cache-control', 'private, max-age=60');
    res.redirect(302, url);
  }
}

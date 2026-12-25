import { Body, Controller, Get, HttpCode, Inject, Param, Post, Put } from '@nestjs/common';
import { sql } from 'kysely';
import { z } from '@edusaas/config';
import { validateWindows } from '@edusaas/domain';
import type { PushSender, VapidKeys } from '@edusaas/messaging';
import { NO_STUDENT } from '../attendance/attendance.service';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../authz/authorization.service';
import { Internal, RequirePermission } from '../authz/decorators';
import { badRequest, notFound } from '../common/errors';
import { Ctx, requireMember, requireTenant, type RequestContext } from '../common/request-context';
import { parse, uuid } from '../common/validation';
import { PUSH_SENDER, VAPID_KEYS } from '../infra/message-sender';
import { TEMPLATES } from '../notifications/templates';
import { TenantDb } from '../tenancy/tenant-db.service';
import { CreditsService } from './credits.service';

const MANAGE = 'messaging.credits.manage';
const TENANT_WIDE = { studentId: NO_STUDENT };

/** Kinds an organisation may register DLT and WhatsApp templates for (its own messages). */
const TENANT_KINDS = TEMPLATES.filter(
  (t) =>
    ![
      'login_otp',
      'signup_otp',
      'member_invited',
      'announcement',
      'data_request_update',
      'privacy_request_update',
      'scheduled_report',
    ].includes(t),
);

const settingsBody = z.object({
  officeHoursMode: z.enum(['hold', 'block']),
  officeHours: z
    .array(
      z.object({
        weekday: z.number().int().min(1).max(7),
        start: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
        end: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
      }),
    )
    .max(21),
  creditWarningLevel: z.number().int().min(0).max(1_000_000),
  smsSenderId: z
    .string()
    .regex(/^[A-Za-z0-9]{3,11}$/)
    .nullable(),
  dltEntityId: z
    .string()
    .regex(/^[0-9]{6,30}$/)
    .nullable(),
  smsTemplates: z.partialRecord(
    z.enum(TENANT_KINDS as [string, ...string[]]),
    z.string().regex(/^[0-9]{6,30}$/),
  ),
  whatsappTemplates: z.partialRecord(
    z.enum(TENANT_KINDS as [string, ...string[]]),
    z.object({
      name: z.string().regex(/^[a-z0-9_]{1,512}$/),
      language: z.string().regex(/^[a-z]{2}(_[A-Z]{2})?$/),
    }),
  ),
});

/**
 * Messaging settings and credits (ADR 0011 §4, §5), and push subscriptions (§6).
 * Settings and credit history need `messaging.credits.manage` for the whole
 * organisation; subscribing a device needs only membership.
 */
@Controller('v1')
export class MessagingController {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly credits: CreditsService,
    @Inject(VAPID_KEYS) private readonly vapid: VapidKeys,
    @Inject(PUSH_SENDER) private readonly push: PushSender,
  ) {}

  @Get('messaging/settings')
  @RequirePermission(MANAGE)
  async settings(@Ctx() ctx: RequestContext) {
    this.authz.authorize(ctx, MANAGE, TENANT_WIDE);
    return this.db.run(ctx, async (trx) => {
      const s = await trx.selectFrom('app.comms_setting').selectAll().executeTakeFirst();
      return {
        officeHoursMode: s?.office_hours_mode ?? 'hold',
        officeHours: s?.office_hours ?? [],
        creditWarningLevel: s?.credit_warning_level ?? 100,
        smsSenderId: s?.sms_sender_id ?? null,
        dltEntityId: s?.dlt_entity_id ?? null,
        smsTemplates: s?.sms_templates ?? {},
        whatsappTemplates: s?.whatsapp_templates ?? {},
        kinds: TENANT_KINDS,
        dltRequired: requireTenant(ctx).country === 'IN',
        timezone: requireTenant(ctx).timezone,
      };
    });
  }

  @Put('messaging/settings')
  @RequirePermission(MANAGE)
  async saveSettings(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    this.authz.authorize(ctx, MANAGE, TENANT_WIDE);
    const b = parse(settingsBody, body);
    const errors = validateWindows(b.officeHours);
    if (errors.length) throw badRequest('invalid_windows', errors.join('; '));
    const tenantId = requireTenant(ctx).tenantId;
    const values = {
      office_hours_mode: b.officeHoursMode,
      office_hours: JSON.stringify(b.officeHours),
      credit_warning_level: b.creditWarningLevel,
      sms_sender_id: b.smsSenderId,
      dlt_entity_id: b.dltEntityId,
      sms_templates: JSON.stringify(b.smsTemplates),
      whatsapp_templates: JSON.stringify(b.whatsappTemplates),
      updated_at: new Date(),
    };
    await this.db.run(ctx, async (trx) => {
      await trx
        .insertInto('app.comms_setting')
        .values({ tenant_id: tenantId, ...values })
        .onConflict((oc) => oc.column('tenant_id').doUpdateSet(values))
        .execute();
      await this.audit.record(trx, ctx, 'messaging.settings_changed', null, {
        officeHoursMode: b.officeHoursMode,
        smsTemplates: Object.keys(b.smsTemplates).length,
        whatsappTemplates: Object.keys(b.whatsappTemplates).length,
      });
    });
    return this.settings(ctx);
  }

  @Get('messaging/credits')
  @RequirePermission(MANAGE)
  async creditsView(@Ctx() ctx: RequestContext) {
    this.authz.authorize(ctx, MANAGE, TENANT_WIDE);
    return this.db.run(ctx, async (trx) => {
      const balances = await this.credits.balances(trx);
      const history = await trx
        .selectFrom('app.credit_txn')
        .select(['id', 'channel', 'delta', 'balance_after', 'reason', 'ref', 'note', 'created_at'])
        .where('reason', '!=', 'send')
        .orderBy('created_at', 'desc')
        .limit(50)
        .execute();
      const { rows: usage } = await sql<{
        channel: string;
        day: string;
        credits: string;
        messages: string;
      }>`
        select channel, to_char(date_trunc('day', created_at), 'YYYY-MM-DD') as day,
               -sum(delta) as credits, count(*) as messages
        from app.credit_txn
        where reason = 'send' and created_at > now() - interval '30 days'
        group by 1, 2 order by 2 desc`.execute(trx);
      const { rows: stopped } = await sql<{ channel: string; n: string }>`
        select channel, count(*) n from app.notification
        where status = 'no_credit' and created_at > now() - interval '30 days'
        group by channel`.execute(trx);
      return {
        balances,
        history: history.map((h) => ({
          id: h.id,
          channel: h.channel,
          delta: Number(h.delta),
          balanceAfter: Number(h.balance_after),
          reason: h.reason,
          ref: h.ref,
          note: h.note,
          at: h.created_at,
        })),
        usage: usage.map((u) => ({
          channel: u.channel,
          day: u.day,
          credits: Number(u.credits),
          messages: Number(u.messages),
        })),
        stoppedForCredits: Object.fromEntries(stopped.map((s) => [s.channel, Number(s.n)])),
      };
    });
  }

  // ------------------------------------------------------------------ push

  @Get('push/key')
  key() {
    return { publicKey: this.vapid.publicKey };
  }

  @Post('push/subscriptions')
  async subscribe(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      z.object({
        endpoint: z
          .string()
          .url()
          .max(1000)
          .refine((u) => u.startsWith('https://'), 'https only'),
        keys: z.object({ p256dh: z.string().min(40).max(200), auth: z.string().min(10).max(100) }),
      }),
      body,
    );
    const tenantId = requireTenant(ctx).tenantId;
    const me = requireMember(ctx).membershipId;
    const values = {
      membership_id: me,
      p256dh: b.keys.p256dh,
      auth: b.keys.auth,
      user_agent: ctx.userAgent?.slice(0, 300) ?? null,
    };
    await this.db.run(ctx, (trx) =>
      trx
        .insertInto('app.push_subscription')
        .values({ tenant_id: tenantId, endpoint: b.endpoint, ...values })
        .onConflict((oc) => oc.columns(['tenant_id', 'endpoint']).doUpdateSet(values))
        .execute(),
    );
    return { subscribed: true };
  }

  @Post('push/subscriptions/remove')
  @HttpCode(200)
  async unsubscribe(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(z.object({ endpoint: z.string().max(1000) }), body);
    const me = requireMember(ctx).membershipId;
    await this.db.run(ctx, (trx) =>
      trx
        .deleteFrom('app.push_subscription')
        .where('endpoint', '=', b.endpoint)
        .where('membership_id', '=', me)
        .execute(),
    );
    return { subscribed: false };
  }

  /** Sends a test push to the caller's own devices. */
  @Post('push/test')
  @HttpCode(200)
  async test(@Ctx() ctx: RequestContext) {
    const me = requireMember(ctx).membershipId;
    return this.db.run(ctx, async (trx) => {
      const subs = await trx
        .selectFrom('app.push_subscription')
        .select(['id', 'endpoint', 'p256dh', 'auth'])
        .where('membership_id', '=', me)
        .execute();
      let sent = 0;
      for (const s of subs) {
        const r = await this.push
          .send(s, {
            title: requireTenant(ctx).name,
            body: 'Notifications are on for this device.',
            url: '/notifications',
          })
          .catch(() => 'failed' as const);
        if (r === 'gone')
          await trx.deleteFrom('app.push_subscription').where('id', '=', s.id).execute();
        if (r === 'sent') sent++;
      }
      return { devices: subs.length, sent };
    });
  }
}

/** Control plane → region: purchased and granted credits (ADR 0011 §5). Idempotent per ref. */
@Internal('control')
@Controller('internal/v1/platform')
export class MessagingInternalController {
  constructor(
    private readonly db: TenantDb,
    private readonly credits: CreditsService,
  ) {}

  @Post('tenants/:tenantId/credits')
  @HttpCode(200)
  async add(@Param('tenantId') tenantId: string, @Body() body: unknown) {
    const id = parse(uuid, tenantId);
    const b = parse(
      z.object({
        channel: z.enum(['sms', 'whatsapp']),
        amount: z.number().int().positive().max(10_000_000),
        reason: z.enum(['purchase', 'grant']),
        ref: z.string().min(3).max(200),
        note: z.string().max(500).optional(),
      }),
      body,
    );
    return this.db.runAsSystem(id, async (trx) => {
      const t = await trx.selectFrom('app.tenant').select('tenant_id').executeTakeFirst();
      if (!t) throw notFound('Organisation');
      return this.credits.add(trx, id, b);
    });
  }
}

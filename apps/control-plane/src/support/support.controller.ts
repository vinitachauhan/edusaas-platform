import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { z } from '@edusaas/config';
import { parse, uuid } from '@edusaas/http';
import { WEEKDAYS } from '@edusaas/sla';
import { PlatformAudit } from '../audit/platform-audit.service';
import { BILLING_CLOCK, type BillingClock } from '../billing/infra';
import { RequirePlatform, Staff } from '../infra/decorators';
import { RegionClient } from '../infra/region.client';
import type { StaffContext } from '../infra/staff.guard';
import { SupportClockService } from './clock.service';
import { EscalationService } from './escalation.service';
import { SupportAdminService, SETTING_BOUNDS } from './support-admin.service';
import { TenantInfoService } from './tenant-info.service';
import { TicketsService } from './tickets.service';

const WORK = 'platform.tickets.work';
const ASSIGN = 'platform.tickets.assign';
const SLA_MANAGE = 'platform.sla.manage';

const priority = z.enum(['P1', 'P2', 'P3', 'P4']);
const category = z.enum([
  'how_to',
  'account',
  'billing',
  'configuration',
  'data_fix',
  'bug',
  'other',
]);
const status = z.enum(['new', 'open', 'pending_tenant', 'escalated', 'resolved', 'closed']);
const key = z.string().regex(/^[a-z][a-z0-9_]{1,39}$/);
const country = z.string().regex(/^[A-Z]{2}$/);
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$|^24:00$/);
const text = (max: number) => z.string().trim().min(1).max(max);

const hours = z.record(z.enum(WEEKDAYS), z.array(z.tuple([time, time])).max(4));

/**
 * The support desk (ADR 0006 §2–6): queues, tickets, replies and notes, assignment,
 * SLA settings and report, canned replies, escalation and the tenant context panel.
 */
@Controller('v1/support')
export class SupportController {
  constructor(
    private readonly tickets: TicketsService,
    private readonly admin: SupportAdminService,
    private readonly escalation: EscalationService,
    private readonly info: TenantInfoService,
    private readonly supportClock: SupportClockService,
    @Inject(BILLING_CLOCK) private readonly clock: BillingClock,
    private readonly regions: RegionClient,
    private readonly audit: PlatformAudit,
  ) {}

  // ---------------------------------------------------------------- tickets

  @Get('tickets')
  @RequirePlatform(WORK)
  list(@Staff() me: StaffContext, @Query() q: unknown) {
    const f = parse(
      z.object({
        queue: key.optional(),
        status: z.union([z.literal('open'), z.literal('all'), status]).default('open'),
        assignee: z.union([z.literal('me'), z.literal('unassigned'), uuid]).optional(),
        tenantId: uuid.optional(),
        breached: z
          .enum(['true', 'false'])
          .transform((v) => v === 'true')
          .optional(),
        q: z.string().trim().max(100).optional(),
        cursor: z.string().max(100).optional(),
        limit: z.coerce.number().int().min(1).max(100).default(50),
      }),
      q,
    );
    return this.tickets.list(me, f);
  }

  @Post('tickets')
  @RequirePlatform(WORK)
  async create(@Staff() me: StaffContext, @Body() body: unknown) {
    const b = parse(
      z.object({
        tenantId: uuid.nullable(),
        channel: z.enum(['phone', 'staff', 'email', 'whatsapp']),
        requester: z.object({
          name: text(200),
          email: z.string().email().max(254).nullable().default(null),
          phone: z.string().max(20).nullable().default(null),
        }),
        subject: text(200),
        body: text(20_000),
        category,
        priority: priority.optional(),
      }),
      body,
    );
    const tenant = b.tenantId ? await this.info.snapshot(b.tenantId) : null;
    return this.tickets.create({ ...b, tenant }, me);
  }

  @Get('tickets/:id')
  @RequirePlatform(WORK)
  get(@Param('id') id: string) {
    return this.tickets.get(parse(uuid, id));
  }

  @Post('tickets/:id/reply')
  @HttpCode(200)
  @RequirePlatform(WORK)
  reply(@Staff() me: StaffContext, @Param('id') id: string, @Body() body: unknown) {
    const b = parse(
      z.object({
        body: text(20_000),
        status: z.enum(['open', 'pending_tenant', 'resolved']).optional(),
      }),
      body,
    );
    return this.tickets.reply(me, parse(uuid, id), b);
  }

  @Post('tickets/:id/note')
  @HttpCode(200)
  @RequirePlatform(WORK)
  note(@Staff() me: StaffContext, @Param('id') id: string, @Body() body: unknown) {
    return this.tickets.note(
      me,
      parse(uuid, id),
      parse(z.object({ body: text(20_000) }), body).body,
    );
  }

  @Post('tickets/:id/status')
  @HttpCode(200)
  @RequirePlatform(WORK)
  setStatus(@Staff() me: StaffContext, @Param('id') id: string, @Body() body: unknown) {
    const b = parse(z.object({ status: status.exclude(['new', 'escalated']) }), body);
    return this.tickets.setStatus(me, parse(uuid, id), b.status);
  }

  @Post('tickets/:id/priority')
  @HttpCode(200)
  @RequirePlatform(WORK)
  setPriority(@Staff() me: StaffContext, @Param('id') id: string, @Body() body: unknown) {
    return this.tickets.setPriority(
      me,
      parse(uuid, id),
      parse(z.object({ priority }), body).priority,
    );
  }

  @Post('tickets/:id/category')
  @HttpCode(200)
  @RequirePlatform(WORK)
  setCategory(@Staff() me: StaffContext, @Param('id') id: string, @Body() body: unknown) {
    return this.tickets.setCategory(
      me,
      parse(uuid, id),
      parse(z.object({ category }), body).category,
    );
  }

  @Post('tickets/:id/assign')
  @HttpCode(200)
  @RequirePlatform(WORK)
  assign(@Staff() me: StaffContext, @Param('id') id: string, @Body() body: unknown) {
    return this.tickets.assign(
      me,
      parse(uuid, id),
      parse(z.object({ assignee: uuid.nullable() }), body).assignee,
    );
  }

  @Post('tickets/:id/queue')
  @HttpCode(200)
  @RequirePlatform(WORK)
  move(@Staff() me: StaffContext, @Param('id') id: string, @Body() body: unknown) {
    return this.tickets.move(me, parse(uuid, id), parse(z.object({ queue: key }), body).queue);
  }

  @Post('tickets/:id/tenant')
  @HttpCode(200)
  @RequirePlatform(WORK)
  linkTenant(@Staff() me: StaffContext, @Param('id') id: string, @Body() body: unknown) {
    return this.tickets.linkTenant(
      me,
      parse(uuid, id),
      parse(z.object({ tenantId: uuid }), body).tenantId,
    );
  }

  @Get('tickets/:id/canned/:cannedId')
  @RequirePlatform(WORK)
  canned(@Staff() me: StaffContext, @Param('id') id: string, @Param('cannedId') cannedId: string) {
    return this.tickets.renderCanned(me, parse(uuid, id), parse(uuid, cannedId));
  }

  /** A short-lived link to an attachment, signed by the region that holds the file. */
  @Post('tickets/:id/attachments/url')
  @HttpCode(200)
  @RequirePlatform(WORK)
  async attachmentUrl(@Staff() me: StaffContext, @Param('id') id: string, @Body() body: unknown) {
    const ticketId = parse(uuid, id);
    const a = await this.tickets.attachment(
      ticketId,
      parse(z.object({ key: z.string().max(500) }), body).key,
    );
    const u = await this.regions.call<{ url: string }>(
      a.region,
      'POST',
      '/internal/v1/platform/files/url',
      { key: a.key, name: a.name },
    );
    await this.audit.record(me, {
      action: 'support.attachment_opened',
      target: { type: 'ticket', id: ticketId },
      metadata: { name: a.name },
    });
    return u;
  }

  @Post('tickets/:id/escalate')
  @HttpCode(200)
  @RequirePlatform(WORK)
  escalate(@Staff() me: StaffContext, @Param('id') id: string, @Body() body: unknown) {
    return this.escalation.escalate(
      me,
      parse(uuid, id),
      parse(z.object({ title: text(200), summary: text(10_000) }), body),
    );
  }

  /** Local and test only: moves a simulated issue so the status sync can be seen end to end. */
  @Post('issues/:linkId/simulate')
  @HttpCode(200)
  @RequirePlatform(WORK)
  simulate(@Staff() me: StaffContext, @Param('linkId') linkId: string, @Body() body: unknown) {
    const b = parse(
      z.object({ category: z.enum(['todo', 'in_progress', 'done', 'cancelled']) }),
      body,
    );
    return this.escalation.simulate(me, parse(uuid, linkId), b.category);
  }

  @Get('context/:tenantId')
  @RequirePlatform(WORK)
  context(@Param('tenantId') tenantId: string) {
    return this.admin.context(parse(uuid, tenantId));
  }

  // ---------------------------------------------------------------- desk reference data

  @Get('meta')
  @RequirePlatform(WORK)
  async meta() {
    const [queues, agents, canned] = await Promise.all([
      this.admin.queues(),
      this.admin.agents(),
      this.admin.canned(),
    ]);
    return { queues, agents, canned, tracker: this.escalation.trackerName };
  }

  // ---------------------------------------------------------------- queues and canned replies

  @Put('queues/:key')
  @RequirePlatform(ASSIGN)
  saveQueue(@Staff() me: StaffContext, @Param('key') k: string, @Body() body: unknown) {
    const b = parse(
      z.object({
        name: text(100),
        tier: z.enum(['L1', 'L2', 'L3']),
        description: z.string().trim().max(500).default(''),
        categories: z.array(category).max(10),
        active: z.boolean(),
        sort: z.number().int().min(0).max(1000),
      }),
      body,
    );
    return this.admin.saveQueue(me, parse(key, k), b);
  }

  @Get('canned')
  @RequirePlatform(WORK)
  cannedList(@Query('all') all?: string) {
    return this.admin.canned(all === 'true');
  }

  @Post('canned')
  @RequirePlatform(ASSIGN)
  createCanned(@Staff() me: StaffContext, @Body() body: unknown) {
    return this.admin.saveCanned(me, null, this.cannedBody(body));
  }

  @Put('canned/:id')
  @RequirePlatform(ASSIGN)
  updateCanned(@Staff() me: StaffContext, @Param('id') id: string, @Body() body: unknown) {
    return this.admin.saveCanned(me, parse(uuid, id), this.cannedBody(body));
  }

  private cannedBody(body: unknown) {
    return parse(
      z.object({
        title: text(100),
        body: text(10_000),
        queueKey: key.nullable().default(null),
        active: z.boolean().default(true),
      }),
      body,
    );
  }

  // ---------------------------------------------------------------- SLA

  @Get('sla/report')
  @RequirePlatform('platform.sla.view', SLA_MANAGE)
  report(@Query() q: unknown) {
    const r = parse(z.object({ from: day.optional(), to: day.optional() }), q);
    const now = this.clock.now();
    const to = r.to ? new Date(Date.parse(`${r.to}T00:00:00Z`) + 86_400_000) : now;
    const from = r.from
      ? new Date(`${r.from}T00:00:00Z`)
      : new Date(to.getTime() - 30 * 86_400_000);
    return this.admin.report(from, to);
  }

  @Get('sla/policies')
  @RequirePlatform('platform.sla.view', SLA_MANAGE)
  policies() {
    return this.admin.policies();
  }

  @Post('sla/policies')
  @RequirePlatform(SLA_MANAGE)
  createPolicy(@Staff() me: StaffContext, @Body() body: unknown) {
    return this.admin.savePolicy(me, null, this.policyBody(body));
  }

  @Put('sla/policies/:id')
  @RequirePlatform(SLA_MANAGE)
  updatePolicy(@Staff() me: StaffContext, @Param('id') id: string, @Body() body: unknown) {
    return this.admin.savePolicy(me, parse(uuid, id), this.policyBody(body));
  }

  @Delete('sla/policies/:id')
  @RequirePlatform(SLA_MANAGE)
  deletePolicy(@Staff() me: StaffContext, @Param('id') id: string) {
    return this.admin.deletePolicy(me, parse(uuid, id));
  }

  private policyBody(body: unknown) {
    const minutes = z
      .number()
      .int()
      .min(1)
      .max(60 * 24 * 30);
    return parse(
      z.object({
        name: text(100),
        planKey: key.nullable().default(null),
        country: country.nullable().default(null),
        tenantId: uuid.nullable().default(null),
        calendarKey: key.nullable().default(null),
        channels: z
          .array(z.enum(['in_app', 'email', 'whatsapp', 'phone']))
          .max(4)
          .default([]),
        firstResponseMinutes: minutes,
        p1ResponseMinutes: minutes,
        p1Always: z.boolean().default(false),
        resolutionMinutes: minutes.nullable().default(null),
      }),
      body,
    );
  }

  @Get('sla/calendars')
  @RequirePlatform('platform.sla.view', SLA_MANAGE)
  calendars() {
    return this.admin.calendars();
  }

  @Put('sla/calendars/:key')
  @RequirePlatform(SLA_MANAGE)
  saveCalendar(@Staff() me: StaffContext, @Param('key') k: string, @Body() body: unknown) {
    const b = parse(
      z.object({
        name: text(100),
        country: country.nullable().default(null),
        isCountryDefault: z.boolean().default(false),
        hours,
      }),
      body,
    );
    return this.admin.saveCalendar(me, parse(key, k), b);
  }

  @Post('sla/calendars/:key/holidays')
  @RequirePlatform(SLA_MANAGE)
  addHoliday(@Staff() me: StaffContext, @Param('key') k: string, @Body() body: unknown) {
    const b = parse(z.object({ day, name: text(100) }), body);
    return this.admin.addHoliday(me, parse(key, k), b.day, b.name);
  }

  @Delete('sla/calendars/:key/holidays/:day')
  @RequirePlatform(SLA_MANAGE)
  removeHoliday(@Staff() me: StaffContext, @Param('key') k: string, @Param('day') d: string) {
    return this.admin.removeHoliday(me, parse(key, k), parse(day, d));
  }

  @Get('settings')
  @RequirePlatform(WORK, SLA_MANAGE)
  settings() {
    return this.admin.settings();
  }

  @Put('settings')
  @RequirePlatform(SLA_MANAGE)
  saveSettings(@Staff() me: StaffContext, @Body() body: unknown) {
    const shape = Object.fromEntries(
      Object.keys(SETTING_BOUNDS).map((k) => [k, z.number().int().optional()]),
    );
    const b = parse(z.object(shape).strict(), body) as Record<string, number | undefined>;
    return this.admin.saveSettings(
      me,
      Object.fromEntries(Object.entries(b).filter(([, v]) => v !== undefined)) as Record<
        string,
        number
      >,
    );
  }

  /** Runs the support clock now (breaches, auto-close, sync). Leads only. */
  @Post('clock/run')
  @HttpCode(200)
  @RequirePlatform(ASSIGN)
  runClock() {
    return this.supportClock.tick({ syncIssues: true });
  }
}

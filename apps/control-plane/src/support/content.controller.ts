import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Ip,
  Param,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { z } from '@edusaas/config';
import { parse, type RateLimiter, tooManyRequests, uuid } from '@edusaas/http';
import { Public, RequirePlatform, Staff } from '../infra/decorators';
import type { StaffContext } from '../infra/staff.guard';
import { RATE_LIMITER } from '../infra/tokens';
import { AnnouncementsService } from './announcements.service';
import { KbService } from './kb.service';
import { StatusService } from './status.service';

const text = (max: number) => z.string().trim().min(1).max(max);
const slug = z
  .string()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
  .max(120);
const kbCategory = z.string().regex(/^[a-z][a-z0-9_]{1,40}$/);
const region = z.enum(['in', 'us']);
const impact = z.enum(['none', 'minor', 'major', 'critical']);
const componentKey = z.string().regex(/^[a-z][a-z0-9_]{1,39}$/);

const segment = z
  .object({
    regions: z.array(region).max(2).optional(),
    countries: z
      .array(z.string().regex(/^[A-Z]{2}$/))
      .max(50)
      .optional(),
    plans: z.array(z.string().max(40)).max(20).optional(),
    orgTypes: z.array(z.string().max(40)).max(20).optional(),
    states: z.array(z.string().max(40)).max(20).optional(),
    tenantIds: z.array(uuid).max(500).optional(),
  })
  .strict();

const searchQuery = z.object({
  q: z.string().trim().max(200).optional(),
  category: kbCategory.optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

/** Knowledge-base editing (ADR 0006 §7). */
@Controller('v1/kb')
@RequirePlatform('platform.kb.manage')
export class KbAdminController {
  constructor(private readonly kb: KbService) {}

  @Get('articles')
  list() {
    return this.kb.list();
  }

  @Get('articles/:id')
  get(@Param('id') id: string) {
    return this.kb.get(parse(uuid, id));
  }

  @Post('preview')
  @HttpCode(200)
  preview(@Body() body: unknown) {
    return this.kb.preview(parse(z.object({ body: z.string().max(100_000) }), body).body);
  }

  @Post('articles')
  create(@Staff() me: StaffContext, @Body() body: unknown) {
    return this.kb.save(me, null, this.article(body));
  }

  @Put('articles/:id')
  update(@Staff() me: StaffContext, @Param('id') id: string, @Body() body: unknown) {
    return this.kb.save(me, parse(uuid, id), this.article(body));
  }

  @Post('articles/:id/status')
  @HttpCode(200)
  status(@Staff() me: StaffContext, @Param('id') id: string, @Body() body: unknown) {
    const b = parse(z.object({ status: z.enum(['draft', 'published', 'archived']) }), body);
    return this.kb.setStatus(me, parse(uuid, id), b.status);
  }

  private article(body: unknown) {
    return parse(
      z.object({
        slug,
        title: text(200),
        summary: z.string().trim().max(500).default(''),
        body: text(100_000),
        category: kbCategory,
        audience: z.enum(['public', 'tenant', 'internal']),
      }),
      body,
    );
  }
}

/** Agents read every audience (internal articles included) from the desk. */
@Controller('v1/support/kb')
@RequirePlatform('platform.tickets.work', 'platform.kb.manage')
export class KbAgentController {
  constructor(private readonly kb: KbService) {}

  @Get('search')
  search(@Query() q: unknown) {
    const s = parse(searchQuery, q);
    return this.kb.search('internal', s.q, s.category, s.limit);
  }

  @Get('articles/:slug')
  read(@Param('slug') s: string) {
    return this.kb.read('internal', parse(slug, s));
  }
}

/** Announcements (ADR 0006 §8): banners and email by segment. */
@Controller('v1/announcements')
@RequirePlatform('platform.announcements.manage')
export class AnnouncementsController {
  constructor(private readonly announcements: AnnouncementsService) {}

  @Get()
  list() {
    return this.announcements.list();
  }

  @Post('reach')
  @HttpCode(200)
  reach(@Body() body: unknown) {
    return this.announcements.reach(parse(z.object({ segment }), body).segment);
  }

  @Get(':id')
  get(@Param('id') id: string) {
    return this.announcements.get(parse(uuid, id));
  }

  @Post()
  create(@Staff() me: StaffContext, @Body() body: unknown) {
    return this.announcements.save(me, null, this.input(body));
  }

  @Put(':id')
  update(@Staff() me: StaffContext, @Param('id') id: string, @Body() body: unknown) {
    return this.announcements.save(me, parse(uuid, id), this.input(body));
  }

  @Post(':id/publish')
  @HttpCode(200)
  publish(@Staff() me: StaffContext, @Param('id') id: string) {
    return this.announcements.publish(me, parse(uuid, id));
  }

  @Post(':id/cancel')
  @HttpCode(200)
  cancel(@Staff() me: StaffContext, @Param('id') id: string) {
    return this.announcements.cancel(me, parse(uuid, id));
  }

  private input(body: unknown) {
    return parse(
      z
        .object({
          title: text(150),
          body: text(5000),
          kind: z.enum(['info', 'maintenance', 'feature']),
          channels: z
            .array(z.enum(['banner', 'email']))
            .min(1)
            .max(2),
          segment: segment.default({}),
          startsAt: z.coerce.date(),
          endsAt: z.coerce.date().nullable().default(null),
        })
        .refine((a) => !a.endsAt || a.endsAt > a.startsAt, {
          message: 'The end must be after the start',
          path: ['endsAt'],
        }),
      body,
    );
  }
}

/** Status page management (ADR 0006 §9). */
@Controller('v1/status')
@RequirePlatform('platform.status.manage')
export class StatusAdminController {
  constructor(private readonly status: StatusService) {}

  @Get('components')
  components() {
    return this.status.components();
  }

  @Put('components/:key')
  saveComponent(@Staff() me: StaffContext, @Param('key') key: string, @Body() body: unknown) {
    const b = parse(
      z.object({
        name: text(100),
        description: z.string().trim().max(300).default(''),
        region: region.nullable().default(null),
        sort: z.number().int().min(0).max(1000).default(0),
        active: z.boolean().default(true),
      }),
      body,
    );
    return this.status.saveComponent(me, { key: parse(componentKey, key), ...b });
  }

  @Get('incidents')
  incidents() {
    return this.status.incidents();
  }

  @Get('incidents/:id')
  incident(@Param('id') id: string) {
    return this.status.incident(parse(uuid, id));
  }

  @Post('incidents')
  open(@Staff() me: StaffContext, @Body() body: unknown) {
    const b = parse(
      z
        .object({
          kind: z.enum(['incident', 'maintenance']),
          title: text(200),
          impact,
          components: z.array(componentKey).min(1).max(20),
          scheduledStart: z.coerce.date().nullable().default(null),
          scheduledEnd: z.coerce.date().nullable().default(null),
          message: text(5000),
        })
        .refine(
          (i) =>
            i.kind === 'incident' ||
            (i.scheduledStart && i.scheduledEnd && i.scheduledEnd > i.scheduledStart),
          {
            message: 'Planned maintenance needs a start and a later end',
            path: ['scheduledEnd'],
          },
        ),
      body,
    );
    return this.status.open(me, b);
  }

  @Post('incidents/:id/updates')
  update(@Staff() me: StaffContext, @Param('id') id: string, @Body() body: unknown) {
    const b = parse(
      z.object({
        status: z.enum([
          'investigating',
          'identified',
          'monitoring',
          'resolved',
          'scheduled',
          'in_progress',
          'completed',
        ]),
        message: text(5000),
        impact: impact.optional(),
      }),
      body,
    );
    return this.status.update(me, parse(uuid, id), b);
  }
}

/**
 * Anonymous reads: the public status page and public help articles. Served with
 * `Access-Control-Allow-Origin: *` and no credentials (see setup.ts).
 */
@Public()
@Controller('v1/public')
export class PublicContentController {
  constructor(
    private readonly kb: KbService,
    private readonly status: StatusService,
    @Inject(RATE_LIMITER) private readonly limiter: RateLimiter,
  ) {}

  @Get('status')
  summary() {
    return this.status.publicSummary();
  }

  @Get('kb/search')
  search(@Query() q: unknown) {
    const s = parse(searchQuery, q);
    return this.kb.search('public', s.q, s.category, s.limit);
  }

  @Get('kb/categories')
  categories() {
    return this.kb.categories('public');
  }

  @Get('kb/articles/:slug')
  read(@Param('slug') s: string) {
    return this.kb.read('public', parse(slug, s));
  }

  @Post('kb/articles/:slug/feedback')
  @HttpCode(204)
  async feedback(@Param('slug') s: string, @Body() body: unknown, @Ip() ip: string) {
    const r = await this.limiter.hit(`kb-feedback:${ip}`, 30, 3600);
    if (!r.allowed) throw tooManyRequests(r.retryAfterSeconds);
    await this.kb.feedback(
      'public',
      parse(slug, s),
      parse(z.object({ helpful: z.boolean() }), body).helpful,
    );
  }
}

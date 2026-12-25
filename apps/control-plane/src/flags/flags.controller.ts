import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { z } from '@edusaas/config';
import { conflict, forbidden, notFound, parse, uuid } from '@edusaas/http';
import { ORG_TYPES } from '@edusaas/permissions';
import { PlatformAudit } from '../audit/platform-audit.service';
import { CONTROL_ENV, type ControlEnv } from '../env';
import { Internal, RequirePlatform, Staff } from '../infra/decorators';
import type { StaffContext } from '../infra/staff.guard';
import { CONTROL_DB, type ControlDb } from '../infra/tokens';
import { FlagsService } from './flags.service';

const flagKey = z.string().regex(/^[a-z][a-z0-9_.-]{1,99}$/);
const rule = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('tenant'), value: uuid, enabled: z.boolean() }),
  z.object({ kind: z.literal('plan'), value: z.string().min(1).max(50), enabled: z.boolean() }),
  z.object({ kind: z.literal('org_type'), value: z.enum(ORG_TYPES), enabled: z.boolean() }),
  z.object({
    kind: z.literal('percentage'),
    percent: z.number().int().min(0).max(100),
    enabled: z.boolean(),
  }),
]);

/** Feature flags per plan, org type, tenant and percentage (ADR 0004). */
@Controller('v1/flags')
export class FlagsController {
  constructor(
    @Inject(CONTROL_ENV) private readonly env: ControlEnv,
    @Inject(CONTROL_DB) private readonly db: ControlDb,
    private readonly flags: FlagsService,
    private readonly audit: PlatformAudit,
  ) {}

  /** Developers change flags outside production only. */
  private assertCanManage(me: StaffContext) {
    if (me.permissions.has('platform.flags.manage')) return;
    if (me.permissions.has('platform.flags.manage_nonprod') && this.env.APP_ENV !== 'production')
      return;
    throw forbidden(
      this.env.APP_ENV === 'production'
        ? 'Only flag managers change flags in production'
        : undefined,
    );
  }

  @RequirePlatform('platform.flags.view', 'platform.flags.manage')
  @Get()
  list(@Query('archived') archived?: string) {
    return this.flags.definitions(archived === 'true');
  }

  /** Preview: what every flag resolves to for one tenant. */
  @RequirePlatform('platform.flags.view', 'platform.flags.manage')
  @Get('evaluate/:tenantId')
  evaluate(@Param('tenantId') tenantId: string) {
    return this.flags.forTenant(parse(uuid, tenantId));
  }

  @RequirePlatform('platform.flags.manage', 'platform.flags.manage_nonprod')
  @Post()
  async create(@Staff() me: StaffContext, @Body() body: unknown) {
    this.assertCanManage(me);
    const b = parse(
      z.object({
        key: flagKey,
        description: z.string().trim().max(500).default(''),
        defaultEnabled: z.boolean().default(false),
      }),
      body,
    );
    const r = await this.db
      .insertInto('platform.feature_flag')
      .values({ key: b.key, description: b.description, default_enabled: b.defaultEnabled })
      .onConflict((oc) => oc.doNothing())
      .executeTakeFirst();
    if (Number(r.numInsertedOrUpdatedRows ?? 0) === 0)
      throw conflict('flag_exists', 'A flag with this key already exists');
    await this.audit.record(me, {
      action: 'flag.created',
      target: { type: 'flag', id: b.key },
      metadata: b,
    });
    return { key: b.key };
  }

  @RequirePlatform('platform.flags.manage', 'platform.flags.manage_nonprod')
  @Patch(':key')
  async update(@Staff() me: StaffContext, @Param('key') key: string, @Body() body: unknown) {
    this.assertCanManage(me);
    const k = parse(flagKey, key);
    const b = parse(
      z.object({
        description: z.string().trim().max(500).optional(),
        defaultEnabled: z.boolean().optional(),
        archived: z.boolean().optional(),
      }),
      body,
    );
    const r = await this.db
      .updateTable('platform.feature_flag')
      .set({
        ...(b.description !== undefined ? { description: b.description } : {}),
        ...(b.defaultEnabled !== undefined ? { default_enabled: b.defaultEnabled } : {}),
        ...(b.archived !== undefined ? { archived_at: b.archived ? new Date() : null } : {}),
        updated_at: new Date(),
      })
      .where('key', '=', k)
      .executeTakeFirst();
    if (Number(r.numUpdatedRows) === 0) throw notFound('Flag');
    await this.audit.record(me, {
      action: 'flag.updated',
      target: { type: 'flag', id: k },
      metadata: b,
    });
    return { key: k };
  }

  /** Adds a rule, or replaces the rule for the same target. */
  @RequirePlatform('platform.flags.manage', 'platform.flags.manage_nonprod')
  @Post(':key/rules')
  async setRule(@Staff() me: StaffContext, @Param('key') key: string, @Body() body: unknown) {
    this.assertCanManage(me);
    const k = parse(flagKey, key);
    const b = parse(rule, body);
    const flag = await this.db
      .selectFrom('platform.feature_flag')
      .select('key')
      .where('key', '=', k)
      .executeTakeFirst();
    if (!flag) throw notFound('Flag');
    const value = b.kind === 'percentage' ? null : b.value;
    const percent = b.kind === 'percentage' ? b.percent : null;
    if (b.kind === 'tenant') {
      const t = await this.db
        .selectFrom('platform.tenant_directory')
        .select('tenant_id')
        .where('tenant_id', '=', b.value)
        .executeTakeFirst();
      if (!t) throw notFound('Organisation');
    }
    const id = await this.db.transaction().execute(async (trx) => {
      await trx
        .deleteFrom('platform.feature_flag_rule')
        .where('flag_key', '=', k)
        .where('kind', '=', b.kind)
        .where((eb) => (value === null ? eb('value', 'is', null) : eb('value', '=', value)))
        .execute();
      const r = await trx
        .insertInto('platform.feature_flag_rule')
        .values({
          flag_key: k,
          kind: b.kind,
          value,
          percent,
          enabled: b.enabled,
          created_by: me.staffId,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.audit.record(
        me,
        {
          action: 'flag.rule_set',
          target: { type: 'flag', id: k },
          tenantId: b.kind === 'tenant' ? b.value : null,
          metadata: b,
        },
        trx,
      );
      return r.id;
    });
    return { id };
  }

  @RequirePlatform('platform.flags.manage', 'platform.flags.manage_nonprod')
  @Delete(':key/rules/:id')
  @HttpCode(204)
  async removeRule(@Staff() me: StaffContext, @Param('key') key: string, @Param('id') id: string) {
    this.assertCanManage(me);
    const k = parse(flagKey, key);
    const r = await this.db
      .deleteFrom('platform.feature_flag_rule')
      .where('id', '=', parse(uuid, id))
      .where('flag_key', '=', k)
      .returning(['kind', 'value', 'percent'])
      .executeTakeFirst();
    if (!r) throw notFound('Rule');
    await this.audit.record(me, {
      action: 'flag.rule_removed',
      target: { type: 'flag', id: k },
      metadata: r,
    });
  }
}

/** Regions fetch a tenant's evaluated flags (cached there for 30 s). */
@Internal()
@Controller('internal/v1/tenants')
export class FlagsInternalController {
  constructor(private readonly flags: FlagsService) {}

  @Get(':tenantId/flags')
  async tenantFlags(@Param('tenantId') tenantId: string) {
    return { flags: await this.flags.forTenant(parse(uuid, tenantId)) };
  }
}

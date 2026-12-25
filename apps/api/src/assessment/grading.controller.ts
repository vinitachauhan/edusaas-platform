import { Body, Controller, Delete, Get, Param, Patch, Post } from '@nestjs/common';
import { z } from '@edusaas/config';
import { DEFAULT_REPORT_CARD, reportCardOptions } from '@edusaas/data-jobs';
import {
  GRADING_AGGREGATES,
  GRADING_BASES,
  GRADING_TEMPLATES,
  gradingTemplate,
  validateRules,
  type GradingRules,
} from '@edusaas/domain';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../authz/authorization.service';
import { RequirePermission } from '../authz/decorators';
import { badRequest, conflict, forbidden, notFound } from '../common/errors';
import { Ctx, requireSession, requireTenant, type RequestContext } from '../common/request-context';
import { optText, text } from '../common/tenant-data';
import { parse, uuid } from '../common/validation';
import { TenantDb, type TenantTrx } from '../tenancy/tenant-db.service';
import { P } from './assessment.service';

const rulesSchema = z.object({
  basis: z.enum(GRADING_BASES),
  bands: z
    .array(
      z.object({
        min: z.number().min(0).max(100),
        grade: z.string().trim().min(1).max(20),
        points: z.number().min(0).max(100).nullable(),
        label: z.string().trim().max(60).optional(),
      }),
    )
    .min(1)
    .max(20),
  passPercent: z.number().min(0).max(100).nullable(),
  aggregate: z.enum(GRADING_AGGREGATES),
  decimals: z.number().int().min(0).max(2),
  gpaScale: z.number().positive().max(100).optional(),
});

/** 400 with each problem when rules do not make sense (ADR 0009 §3). */
function checkRules(r: GradingRules) {
  const problems = validateRules(r);
  if (problems.length)
    throw badRequest('invalid_rules', 'The grading rules have problems', { problems });
  return r;
}

const templateOptions = z
  .object({
    title: z.string().trim().min(1).max(80),
    showAssessments: z.boolean(),
    showRank: z.boolean(),
    showPercentile: z.boolean(),
    showAttendance: z.boolean(),
    showRemarks: z.boolean(),
    showGradeScale: z.boolean(),
    footer: z.string().trim().max(300),
    classSignatureLabel: z.string().trim().min(1).max(40),
    principalSignatureLabel: z.string().trim().min(1).max(40),
  })
  .partial();

/**
 * Grading schemes with append-only versions, report-card templates and the results
 * setting (ADR 0009 §3, §5, §6). Schemes are organisation-wide: grading.manage is a
 * tenant-scope permission.
 */
@Controller('v1')
export class GradingController {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
  ) {}

  @Get('grading/templates')
  @RequirePermission(P.VIEW)
  templates() {
    return { templates: GRADING_TEMPLATES };
  }

  @Get('grading/schemes')
  @RequirePermission(P.VIEW)
  async schemes(@Ctx() ctx: RequestContext) {
    return this.db.run(ctx, async (trx) => {
      const schemes = await trx
        .selectFrom('app.grading_scheme')
        .selectAll()
        .orderBy('archived_at', 'desc')
        .orderBy('name')
        .execute();
      const versions = await trx
        .selectFrom('app.grading_scheme_version')
        .select(['id', 'scheme_id', 'version', 'rules', 'note', 'created_at'])
        .orderBy('version', 'desc')
        .execute();
      return {
        schemes: schemes.map((s) => {
          const vs = versions.filter((v) => v.scheme_id === s.id);
          const latest = vs[0]!;
          return {
            id: s.id,
            name: s.name,
            templateKey: s.template_key,
            archived: !!s.archived_at,
            latest: {
              id: latest.id,
              version: latest.version,
              rules: latest.rules,
              note: latest.note,
              createdAt: latest.created_at,
            },
            versions: vs.map((v) => ({ id: v.id, version: v.version, createdAt: v.created_at })),
          };
        }),
      };
    });
  }

  @Get('grading/schemes/:schemeId')
  @RequirePermission(P.VIEW)
  async scheme(@Param('schemeId') id: string, @Ctx() ctx: RequestContext) {
    const schemeId = parse(uuid, id);
    return this.db.run(ctx, async (trx) => {
      const s = await this.load(trx, schemeId);
      const versions = await trx
        .selectFrom('app.grading_scheme_version')
        .selectAll()
        .where('scheme_id', '=', schemeId)
        .orderBy('version', 'desc')
        .execute();
      const used = await trx
        .selectFrom('app.result_set')
        .select(['scheme_version_id', (eb) => eb.fn.countAll<string>().as('n')])
        .where(
          'scheme_version_id',
          'in',
          versions.map((v) => v.id),
        )
        .groupBy('scheme_version_id')
        .execute();
      const usedBy = new Map(used.map((u) => [u.scheme_version_id, Number(u.n)]));
      return {
        id: s.id,
        name: s.name,
        templateKey: s.template_key,
        archived: !!s.archived_at,
        versions: versions.map((v) => ({
          id: v.id,
          version: v.version,
          rules: v.rules,
          note: v.note,
          createdAt: v.created_at,
          resultSets: usedBy.get(v.id) ?? 0,
        })),
      };
    });
  }

  @Post('grading/schemes')
  @RequirePermission(P.GRADING)
  async create(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      z
        .object({
          name: text(80),
          templateKey: z.string().max(40).optional(),
          rules: rulesSchema.optional(),
        })
        .refine((x) => !!x.templateKey !== !!x.rules, 'Give a template or rules, not both'),
      body,
    );
    this.authz.authorize(ctx, P.GRADING, {});
    let rules: GradingRules;
    if (b.templateKey) {
      const t = gradingTemplate(b.templateKey);
      if (!t) throw badRequest('unknown_template', 'There is no such grading template');
      rules = structuredClone(t.rules);
    } else rules = checkRules(b.rules as GradingRules);
    const tenantId = requireTenant(ctx).tenantId;
    const userId = requireSession(ctx).userId;
    return this.db.run(ctx, async (trx) => {
      const dup = await trx
        .selectFrom('app.grading_scheme')
        .select('id')
        .where('name', '=', b.name)
        .executeTakeFirst();
      if (dup) throw conflict('name_taken', 'A grading scheme with that name exists');
      const s = await trx
        .insertInto('app.grading_scheme')
        .values({
          tenant_id: tenantId,
          name: b.name,
          template_key: b.templateKey ?? null,
          created_by_user_id: userId,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const v = await trx
        .insertInto('app.grading_scheme_version')
        .values({
          tenant_id: tenantId,
          scheme_id: s.id,
          version: 1,
          rules: JSON.stringify(rules),
          note: b.templateKey ? `From template ${b.templateKey}` : null,
          created_by_user_id: userId,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.audit.record(
        trx,
        ctx,
        'grading.scheme_created',
        { type: 'grading_scheme', id: s.id },
        {
          name: b.name,
          templateKey: b.templateKey ?? null,
        },
      );
      return { id: s.id, versionId: v.id, version: 1 };
    });
  }

  /** Editing makes version n+1; earlier versions and results built on them never change. */
  @Post('grading/schemes/:schemeId/versions')
  @RequirePermission(P.GRADING)
  async version(@Param('schemeId') id: string, @Body() body: unknown, @Ctx() ctx: RequestContext) {
    const schemeId = parse(uuid, id);
    const b = parse(z.object({ rules: rulesSchema, note: optText(200) }), body);
    this.authz.authorize(ctx, P.GRADING, {});
    const rules = checkRules(b.rules as GradingRules);
    return this.db.run(ctx, async (trx) => {
      const s = await this.load(trx, schemeId, true);
      if (s.archived_at) throw conflict('archived', 'This scheme is archived');
      const last = await trx
        .selectFrom('app.grading_scheme_version')
        .select(['version', 'rules'])
        .where('scheme_id', '=', schemeId)
        .orderBy('version', 'desc')
        .executeTakeFirstOrThrow();
      const v = await trx
        .insertInto('app.grading_scheme_version')
        .values({
          tenant_id: requireTenant(ctx).tenantId,
          scheme_id: schemeId,
          version: last.version + 1,
          rules: JSON.stringify(rules),
          note: b.note ?? null,
          created_by_user_id: requireSession(ctx).userId,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.audit.record(
        trx,
        ctx,
        'grading.scheme_versioned',
        { type: 'grading_scheme', id: schemeId },
        {
          version: last.version + 1,
          from: last.rules,
          to: rules,
          note: b.note ?? null,
        },
      );
      return { id: schemeId, versionId: v.id, version: last.version + 1 };
    });
  }

  @Patch('grading/schemes/:schemeId')
  @RequirePermission(P.GRADING)
  async update(@Param('schemeId') id: string, @Body() body: unknown, @Ctx() ctx: RequestContext) {
    const schemeId = parse(uuid, id);
    const b = parse(
      z.object({ name: text(80).optional(), archived: z.boolean().optional() }),
      body,
    );
    this.authz.authorize(ctx, P.GRADING, {});
    return this.db.run(ctx, async (trx) => {
      await this.load(trx, schemeId, true);
      if (b.name) {
        const dup = await trx
          .selectFrom('app.grading_scheme')
          .select('id')
          .where('name', '=', b.name)
          .where('id', '<>', schemeId)
          .executeTakeFirst();
        if (dup) throw conflict('name_taken', 'A grading scheme with that name exists');
      }
      await trx
        .updateTable('app.grading_scheme')
        .set({
          ...(b.name ? { name: b.name } : {}),
          ...(b.archived === undefined ? {} : { archived_at: b.archived ? new Date() : null }),
        })
        .where('id', '=', schemeId)
        .execute();
      await this.audit.record(
        trx,
        ctx,
        'grading.scheme_updated',
        { type: 'grading_scheme', id: schemeId },
        b,
      );
      return { ok: true };
    });
  }

  private async load(trx: TenantTrx, id: string, lock = false) {
    let q = trx.selectFrom('app.grading_scheme').selectAll().where('id', '=', id);
    if (lock) q = q.forUpdate();
    const s = await q.executeTakeFirst();
    if (!s) throw notFound('Grading scheme');
    return s;
  }

  // ---------------------------------------------------------------- report-card templates

  @Get('report-card-templates')
  @RequirePermission(P.VIEW)
  async cardTemplates(@Ctx() ctx: RequestContext) {
    return this.db.run(ctx, async (trx) => {
      const rows = await trx
        .selectFrom('app.report_card_template')
        .selectAll()
        .orderBy('name')
        .execute();
      return {
        defaults: DEFAULT_REPORT_CARD,
        templates: rows.map((r) => ({
          id: r.id,
          name: r.name,
          options: reportCardOptions(r.options),
          updatedAt: r.updated_at,
        })),
      };
    });
  }

  @Post('report-card-templates')
  @RequirePermission(P.GRADING)
  async createCardTemplate(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(z.object({ name: text(80), options: templateOptions.default({}) }), body);
    this.authz.authorize(ctx, P.GRADING, {});
    return this.db.run(ctx, async (trx) => {
      const dup = await trx
        .selectFrom('app.report_card_template')
        .select('id')
        .where('name', '=', b.name)
        .executeTakeFirst();
      if (dup) throw conflict('name_taken', 'A template with that name exists');
      const r = await trx
        .insertInto('app.report_card_template')
        .values({
          tenant_id: requireTenant(ctx).tenantId,
          name: b.name,
          options: JSON.stringify(reportCardOptions(b.options)),
          updated_at: new Date(),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.audit.record(
        trx,
        ctx,
        'report_card_template.created',
        { type: 'report_card_template', id: r.id },
        {
          name: b.name,
        },
      );
      return { id: r.id };
    });
  }

  @Patch('report-card-templates/:cardTemplateId')
  @RequirePermission(P.GRADING)
  async updateCardTemplate(
    @Param('cardTemplateId') id: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const templateId = parse(uuid, id);
    const b = parse(
      z.object({ name: text(80).optional(), options: templateOptions.optional() }),
      body,
    );
    this.authz.authorize(ctx, P.GRADING, {});
    return this.db.run(ctx, async (trx) => {
      const t = await trx
        .selectFrom('app.report_card_template')
        .selectAll()
        .where('id', '=', templateId)
        .forUpdate()
        .executeTakeFirst();
      if (!t) throw notFound('Template');
      if (b.name && b.name !== t.name) {
        const dup = await trx
          .selectFrom('app.report_card_template')
          .select('id')
          .where('name', '=', b.name)
          .executeTakeFirst();
        if (dup) throw conflict('name_taken', 'A template with that name exists');
      }
      await trx
        .updateTable('app.report_card_template')
        .set({
          name: b.name ?? t.name,
          options: JSON.stringify(
            reportCardOptions({ ...reportCardOptions(t.options), ...b.options }),
          ),
          updated_at: new Date(),
        })
        .where('id', '=', templateId)
        .execute();
      await this.audit.record(
        trx,
        ctx,
        'report_card_template.updated',
        { type: 'report_card_template', id: templateId },
        b,
      );
      return { ok: true };
    });
  }

  @Delete('report-card-templates/:cardTemplateId')
  @RequirePermission(P.GRADING)
  async deleteCardTemplate(@Param('cardTemplateId') id: string, @Ctx() ctx: RequestContext) {
    const templateId = parse(uuid, id);
    this.authz.authorize(ctx, P.GRADING, {});
    return this.db.run(ctx, async (trx) => {
      const r = await trx
        .deleteFrom('app.report_card_template')
        .where('id', '=', templateId)
        .executeTakeFirst();
      if (!Number(r.numDeletedRows)) throw notFound('Template');
      await this.audit.record(trx, ctx, 'report_card_template.deleted', {
        type: 'report_card_template',
        id: templateId,
      });
      return { ok: true };
    });
  }

  // ---------------------------------------------------------------- results setting

  @Get('results/settings')
  @RequirePermission(P.VIEW)
  async settings(@Ctx() ctx: RequestContext) {
    return this.db.run(ctx, async (trx) => {
      const s = await trx.selectFrom('app.result_setting').selectAll().executeTakeFirst();
      return { holdForFeeDues: s?.hold_for_fee_dues ?? false };
    });
  }

  /** Flow 5: "Publishing can hold results for students with fee dues if the tenant turns that on." */
  @Patch('results/settings')
  @RequirePermission(P.GRADING)
  async updateSettings(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(z.object({ holdForFeeDues: z.boolean() }), body);
    if (!this.authz.can(ctx, P.GRADING, {})) throw forbidden();
    return this.db.run(ctx, async (trx) => {
      await trx
        .insertInto('app.result_setting')
        .values({
          tenant_id: requireTenant(ctx).tenantId,
          hold_for_fee_dues: b.holdForFeeDues,
          updated_at: new Date(),
        })
        .onConflict((oc) =>
          oc
            .column('tenant_id')
            .doUpdateSet({ hold_for_fee_dues: b.holdForFeeDues, updated_at: new Date() }),
        )
        .execute();
      await this.audit.record(trx, ctx, 'results.settings_updated', null, b);
      return { holdForFeeDues: b.holdForFeeDues };
    });
  }
}

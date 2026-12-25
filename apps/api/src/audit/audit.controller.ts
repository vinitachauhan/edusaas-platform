import { Controller, Get, Query } from '@nestjs/common';
import { sql } from 'kysely';
import { z } from '@edusaas/config';
import { Ctx, type RequestContext } from '../common/request-context';
import { parse } from '../common/validation';
import { AuthorizationService } from '../authz/authorization.service';
import { RequirePermission } from '../authz/decorators';
import { TenantDb } from '../tenancy/tenant-db.service';

@Controller('v1/audit-log')
export class AuditController {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
  ) {}

  /** The organisation's own audit log, newest first. Branch-filtered views come with Phase 5 data. */
  @Get()
  @RequirePermission('audit.view')
  async list(@Query() query: unknown, @Ctx() ctx: RequestContext) {
    const q = parse(
      z.object({
        limit: z.coerce.number().int().min(1).max(200).default(50),
        beforeSeq: z.coerce.number().int().positive().optional(),
      }),
      query,
    );
    this.authz.authorize(ctx, 'audit.view', {});
    return this.db.run(ctx, (trx) => {
      let qb = trx
        .selectFrom('app.audit_log')
        .select([
          'seq',
          'occurred_at',
          'actor_type',
          'actor_user_id',
          'actor_membership_id',
          'action',
          'target_type',
          'target_id',
          'metadata',
          'ip',
        ])
        .orderBy('seq', 'desc')
        .limit(q.limit);
      if (q.beforeSeq) qb = qb.where('seq', '<', String(q.beforeSeq) as never);
      return qb.execute();
    });
  }

  @Get('verify')
  @RequirePermission('audit.view')
  async verify(@Ctx() ctx: RequestContext) {
    this.authz.authorize(ctx, 'audit.view', {});
    const broken = await this.db.run(
      ctx,
      async (trx) =>
        (
          await sql<{ broken: string | null }>`select app.verify_audit_chain() as broken`.execute(
            trx,
          )
        ).rows[0]!.broken,
    );
    return { intact: broken === null, brokenAtSeq: broken === null ? null : Number(broken) };
  }
}

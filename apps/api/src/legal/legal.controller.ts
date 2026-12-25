import { Body, Controller, Get, Post } from '@nestjs/common';
import { z } from '@edusaas/config';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../authz/authorization.service';
import { NoApiKey, NotDuringImpersonation, RequirePermission } from '../authz/decorators';
import { badRequest, conflict } from '../common/errors';
import { Ctx, requireSession, requireTenant, type RequestContext } from '../common/request-context';
import { parse } from '../common/validation';
import { TenantDb } from '../tenancy/tenant-db.service';
import { documentsFor } from './documents';

const MANAGE = 'tenant.settings.manage';

/**
 * The organisation's acceptance of the DPA and, in the US, the student-privacy
 * terms (ADR 0015 section 8). Only a person can accept: never a key or support staff.
 */
@Controller('v1/settings/legal')
@NoApiKey()
export class LegalController {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
  ) {}

  @Get()
  @RequirePermission(MANAGE)
  async list(@Ctx() ctx: RequestContext) {
    this.authz.authorize(ctx, MANAGE, {});
    const docs = documentsFor(requireTenant(ctx).country);
    const rows = await this.db.run(ctx, (trx) =>
      trx
        .selectFrom('app.legal_acceptance')
        .select(['document', 'version', 'accepted_by_name', 'accepted_at'])
        .orderBy('accepted_at', 'desc')
        .execute(),
    );
    return {
      documents: docs.map((d) => {
        const mine = rows.filter((r) => r.document === d.key);
        const current = mine.find((r) => r.version === d.version);
        return {
          key: d.key,
          title: d.title,
          version: d.version,
          path: d.path,
          accepted: current
            ? { at: new Date(current.accepted_at).toISOString(), by: current.accepted_by_name }
            : null,
          previous: mine
            .filter((r) => r.version !== d.version)
            .map((r) => ({
              version: r.version,
              at: new Date(r.accepted_at).toISOString(),
              by: r.accepted_by_name,
            })),
        };
      }),
      outstanding: docs.filter(
        (d) => !rows.some((r) => r.document === d.key && r.version === d.version),
      ).length,
    };
  }

  @Post('accept')
  @RequirePermission(MANAGE)
  @NotDuringImpersonation()
  async accept(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    this.authz.authorize(ctx, MANAGE, {});
    const b = parse(z.object({ document: z.string().max(60), version: z.string().max(20) }), body);
    const doc = documentsFor(requireTenant(ctx).country).find((d) => d.key === b.document);
    if (!doc) throw badRequest('unknown_document', 'There is no such document to accept');
    if (doc.version !== b.version)
      throw conflict('version_changed', 'A newer version is out. Read it, then accept it.');
    const session = requireSession(ctx);
    return this.db.run(ctx, async (trx) => {
      const me = await trx
        .selectFrom('identity.user_account')
        .select('display_name')
        .where('id', '=', session.userId)
        .executeTakeFirst();
      const row = await trx
        .insertInto('app.legal_acceptance')
        .values({
          tenant_id: requireTenant(ctx).tenantId,
          document: doc.key,
          version: doc.version,
          accepted_by_user_id: session.userId,
          accepted_by_name: me?.display_name ?? 'Unknown',
          ip: ctx.ip ?? null,
        })
        .onConflict((oc) => oc.columns(['tenant_id', 'document', 'version']).doNothing())
        .returning(['accepted_at', 'accepted_by_name'])
        .executeTakeFirst();
      if (!row) throw conflict('already_accepted', 'This version is already accepted');
      await this.audit.record(
        trx,
        ctx,
        'legal.accepted',
        { type: 'tenant', id: requireTenant(ctx).tenantId },
        { document: doc.key, version: doc.version },
      );
      return {
        document: doc.key,
        version: doc.version,
        accepted: { at: new Date(row.accepted_at).toISOString(), by: row.accepted_by_name },
      };
    });
  }
}

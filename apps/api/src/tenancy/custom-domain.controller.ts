import { randomBytes } from 'node:crypto';
import { resolveTxt } from 'node:dns/promises';
import { Body, Controller, Delete, Get, HttpCode, Inject, Post, Put } from '@nestjs/common';
import { sql } from 'kysely';
import { z } from '@edusaas/config';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../authz/authorization.service';
import { NoApiKey, NotDuringImpersonation, RequirePermission } from '../authz/decorators';
import { badRequest, conflict } from '../common/errors';
import { Ctx, requireTenant, type RequestContext } from '../common/request-context';
import { parse } from '../common/validation';
import { API_ENV, type ApiEnv } from '../env';
import { TenantDb } from './tenant-db.service';
import { TenantPools } from './tenant-pools.service';
import { TenantResolver } from './tenant-resolver.service';

const MANAGE = 'tenant.settings.manage';
export const TXT_PREFIX = '_edusaas';
export const TXT_VALUE_PREFIX = 'edusaas-verify=';

/** Looks up TXT records (replaced in tests: no DNS there). */
export type TxtLookup = (name: string) => Promise<string[][]>;
export const TXT_LOOKUP = Symbol('TXT_LOOKUP');
export const systemTxtLookup: TxtLookup = (name) => resolveTxt(name);

const domain = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .regex(/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, 'Not a domain name');

/**
 * A custom domain for the organisation (ADR 0015 section 3), on the Enterprise plan.
 * The organisation proves it holds the domain with a TXT record, then points a CNAME
 * at us; the resolver serves the tenant on that host once verified.
 */
@Controller('v1/settings/custom-domain')
@NoApiKey()
export class CustomDomainController {
  constructor(
    @Inject(API_ENV) private readonly env: ApiEnv,
    @Inject(TXT_LOOKUP) private readonly lookupTxt: TxtLookup,
    private readonly db: TenantDb,
    private readonly pools: TenantPools,
    private readonly resolver: TenantResolver,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
  ) {}

  private cnameTarget() {
    return this.env.CUSTOM_DOMAIN_TARGET ?? `custom.${this.env.TENANT_BASE_DOMAIN}`;
  }

  private async current(tenantId: string) {
    const r = await this.pools.shared.auth
      .selectFrom('app.tenant_route')
      .select(['custom_domain', 'custom_domain_token', 'custom_domain_verified_at'])
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst();
    if (!r?.custom_domain) return { domain: null };
    return {
      domain: r.custom_domain,
      verified: !!r.custom_domain_verified_at,
      verifiedAt: r.custom_domain_verified_at
        ? new Date(r.custom_domain_verified_at).toISOString()
        : null,
      records: [
        {
          type: 'TXT',
          name: `${TXT_PREFIX}.${r.custom_domain}`,
          value: `${TXT_VALUE_PREFIX}${r.custom_domain_token}`,
        },
        { type: 'CNAME', name: r.custom_domain, value: this.cnameTarget() },
      ],
    };
  }

  @Get()
  @RequirePermission(MANAGE)
  async get(@Ctx() ctx: RequestContext) {
    this.authz.requireFeature(ctx, 'custom_domain');
    this.authz.authorize(ctx, MANAGE, {});
    return this.current(requireTenant(ctx).tenantId);
  }

  @Put()
  @RequirePermission(MANAGE)
  @NotDuringImpersonation()
  async set(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    this.authz.requireFeature(ctx, 'custom_domain');
    this.authz.authorize(ctx, MANAGE, {});
    const b = parse(z.object({ domain }), body);
    const base = this.env.TENANT_BASE_DOMAIN.toLowerCase();
    if (b.domain === base || b.domain.endsWith(`.${base}`))
      throw badRequest('domain_is_ours', 'Use a domain your organisation owns');
    if (b.domain.split('.').length < 3)
      throw badRequest(
        'use_a_subdomain',
        'Use a subdomain such as portal.yourschool.org: a CNAME cannot be set on the bare domain',
      );
    const tenantId = requireTenant(ctx).tenantId;
    const token = randomBytes(24).toString('base64url');
    try {
      await sql`select app.set_custom_domain(${tenantId}::uuid, ${b.domain}, ${token})`.execute(
        this.pools.shared.auth,
      );
    } catch (e) {
      if ((e as { code?: string }).code === '23505')
        throw conflict('domain_taken', 'Another organisation already uses this domain');
      throw e;
    }
    this.resolver.invalidate(tenantId);
    await this.db.run(ctx, (trx) =>
      this.audit.record(
        trx,
        ctx,
        'custom_domain.set',
        { type: 'tenant', id: tenantId },
        {
          domain: b.domain,
        },
      ),
    );
    return this.current(tenantId);
  }

  /** Checks the TXT record; the domain starts serving the organisation once it matches. */
  @Post('verify')
  @RequirePermission(MANAGE)
  @HttpCode(200)
  async verify(@Ctx() ctx: RequestContext) {
    this.authz.requireFeature(ctx, 'custom_domain');
    this.authz.authorize(ctx, MANAGE, {});
    const tenantId = requireTenant(ctx).tenantId;
    const now = await this.current(tenantId);
    if (!now.domain) throw conflict('no_domain', 'Add a domain first');
    if (now.verified) return now;
    const expected = now.records![0]!.value;
    let found: string[] = [];
    try {
      found = (await this.lookupTxt(now.records![0]!.name)).map((parts) => parts.join(''));
    } catch {
      // NXDOMAIN or no TXT record yet: the answer below says what to add.
    }
    if (!found.includes(expected))
      throw conflict(
        'txt_not_found',
        `The TXT record ${now.records![0]!.name} with the value ${expected} was not found yet. DNS changes can take up to an hour.`,
      );
    await sql`select app.verify_custom_domain(${tenantId}::uuid, ${now.domain})`.execute(
      this.pools.shared.auth,
    );
    this.resolver.invalidate(tenantId);
    await this.db.run(ctx, (trx) =>
      this.audit.record(
        trx,
        ctx,
        'custom_domain.verified',
        { type: 'tenant', id: tenantId },
        {
          domain: now.domain,
        },
      ),
    );
    return this.current(tenantId);
  }

  @Delete()
  @RequirePermission(MANAGE)
  @NotDuringImpersonation()
  @HttpCode(204)
  async remove(@Ctx() ctx: RequestContext) {
    // No plan check: an organisation that left the plan can still remove its domain.
    this.authz.authorize(ctx, MANAGE, {});
    const tenantId = requireTenant(ctx).tenantId;
    const now = await this.current(tenantId);
    if (!now.domain) return;
    await sql`select app.clear_custom_domain(${tenantId}::uuid)`.execute(this.pools.shared.auth);
    this.resolver.invalidate(tenantId);
    await this.db.run(ctx, (trx) =>
      this.audit.record(
        trx,
        ctx,
        'custom_domain.removed',
        { type: 'tenant', id: tenantId },
        {
          domain: now.domain,
        },
      ),
    );
  }
}

import { isIP } from 'node:net';
import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { sql } from 'kysely';
import { z } from '@edusaas/config';
import { API_KEY_EXCLUDED, getPermission } from '@edusaas/permissions';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../authz/authorization.service';
import { NoApiKey, NotDuringImpersonation, RequirePermission } from '../authz/decorators';
import { badRequest, conflict, notFound } from '../common/errors';
import { Ctx, requireSession, requireTenant, type RequestContext } from '../common/request-context';
import { text } from '../common/tenant-data';
import { parse, uuid } from '../common/validation';
import { TenantDb, type TenantTrx } from '../tenancy/tenant-db.service';
import { ApiKeyAuthService, newApiKey } from './api-key-auth.service';

const MANAGE = 'api_keys.manage';
const MAX_LIFETIME_MS = 366 * 86_400_000;

const cidr = z
  .string()
  .trim()
  .refine((c) => {
    const [net, bits, extra] = c.split('/');
    const family = isIP(net ?? '');
    if (!family || extra !== undefined) return false;
    if (bits === undefined) return true;
    const n = Number(bits);
    return /^\d+$/.test(bits) && n >= 0 && n <= (family === 4 ? 32 : 128);
  }, 'Not an IP address or CIDR block');

type KeyRow = {
  id: string;
  name: string;
  role_id: string;
  role_name: string;
  scope_type: 'tenant' | 'branch';
  branch_id: string | null;
  key_prefix: string;
  ip_allowlist: string[];
  expires_at: Date | string | null;
  last_used_at: Date | string | null;
  last_used_ip: string | null;
  created_at: Date | string;
  revoked_at: Date | string | null;
};

const iso = (d: Date | string | null) => (d === null ? null : new Date(d).toISOString());

const keyView = (k: KeyRow) => ({
  id: k.id,
  name: k.name,
  roleId: k.role_id,
  roleName: k.role_name,
  scopeType: k.scope_type,
  branchId: k.branch_id,
  // Only the prefix is ever shown again: the key itself exists once, at creation.
  keyPrefix: `eak_${k.key_prefix}`,
  ipAllowlist: k.ip_allowlist,
  expiresAt: iso(k.expires_at),
  lastUsedAt: iso(k.last_used_at),
  lastUsedIp: k.last_used_ip,
  createdAt: iso(k.created_at)!,
  revokedAt: iso(k.revoked_at),
});

/** Enterprise API keys (ADR 0015 section 1). Keys cannot manage keys. */
@Controller('v1/api-keys')
@NoApiKey()
export class ApiKeysController {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly auth: ApiKeyAuthService,
  ) {}

  @Get()
  @RequirePermission(MANAGE)
  async list(@Ctx() ctx: RequestContext) {
    this.authz.requireFeature(ctx, 'api_access');
    this.authz.authorize(ctx, MANAGE, {});
    return this.db.run(ctx, async (trx) => ({
      keys: (await this.keys(trx).orderBy('k.created_at', 'desc').execute()).map(keyView),
    }));
  }

  /** What a key with this role and scope would be allowed to do, before creating it. */
  @Get('preview')
  @RequirePermission(MANAGE)
  async preview(@Query() q: Record<string, string>, @Ctx() ctx: RequestContext) {
    this.authz.requireFeature(ctx, 'api_access');
    this.authz.authorize(ctx, MANAGE, {});
    const f = parse(z.object({ roleId: uuid, branchId: uuid.optional() }), q);
    return this.db.run(ctx, (trx) => this.grantsOf(trx, f.roleId, f.branchId ?? null));
  }

  /** Creates a key. The key in the answer is shown this once and never again. */
  @Post()
  @RequirePermission(MANAGE)
  @NotDuringImpersonation()
  async create(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    this.authz.requireFeature(ctx, 'api_access');
    this.authz.authorize(ctx, MANAGE, {});
    const b = parse(
      z.object({
        name: text(80),
        roleId: uuid,
        branchId: uuid.nullish(),
        expiresAt: z.iso.datetime({ offset: true }).nullish(),
        ipAllowlist: z.array(cidr).max(20).default([]),
      }),
      body,
    );
    if (b.expiresAt) {
      const at = Date.parse(b.expiresAt);
      if (at <= Date.now()) throw badRequest('expires_in_past', 'The expiry is in the past');
      if (at > Date.now() + MAX_LIFETIME_MS)
        throw badRequest('expires_too_late', 'A key may last at most a year');
    }
    return this.db.run(ctx, async (trx) => {
      const grants = await this.grantsOf(trx, b.roleId, b.branchId ?? null);
      if (!grants.permissions.length)
        throw badRequest('no_permissions', 'A key with this role and scope could do nothing');
      const k = newApiKey();
      const row = await trx
        .insertInto('app.api_key')
        .values({
          tenant_id: requireTenant(ctx).tenantId,
          name: b.name,
          role_id: b.roleId,
          scope_type: b.branchId ? 'branch' : 'tenant',
          branch_id: b.branchId ?? null,
          key_prefix: k.prefix,
          key_hash: k.hash,
          ip_allowlist: sql<
            string[]
          >`${b.ipAllowlist.map((c) => (c.includes('/') ? c : `${c}/${isIP(c) === 4 ? 32 : 128}`))}::cidr[]`,
          expires_at: b.expiresAt ? new Date(b.expiresAt) : null,
          created_by_user_id: requireSession(ctx).userId,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.audit.record(
        trx,
        ctx,
        'api_keys.created',
        { type: 'api_key', id: row.id },
        {
          name: b.name,
          roleId: b.roleId,
          branchId: b.branchId ?? null,
          expiresAt: b.expiresAt ?? null,
          ipAllowlist: b.ipAllowlist,
          prefix: k.prefix,
        },
      );
      const created = await this.keys(trx).where('k.id', '=', row.id).executeTakeFirstOrThrow();
      return { apiKey: keyView(created), key: k.key, ...grants };
    });
  }

  @Post(':keyId/rotate')
  @RequirePermission(MANAGE)
  @NotDuringImpersonation()
  @HttpCode(200)
  async rotate(@Param('keyId') id: string, @Ctx() ctx: RequestContext) {
    this.authz.requireFeature(ctx, 'api_access');
    this.authz.authorize(ctx, MANAGE, {});
    const keyId = parse(uuid, id);
    return this.db.run(ctx, async (trx) => {
      const current = await this.keys(trx).where('k.id', '=', keyId).executeTakeFirst();
      if (!current) throw notFound('API key');
      if (current.revoked_at) throw conflict('revoked', 'This key has been revoked');
      const k = newApiKey();
      await trx
        .updateTable('app.api_key')
        .set({ key_prefix: k.prefix, key_hash: k.hash, last_used_at: null, last_used_ip: null })
        .where('id', '=', keyId)
        .execute();
      await this.audit.record(
        trx,
        ctx,
        'api_keys.rotated',
        { type: 'api_key', id: keyId },
        {
          prefix: k.prefix,
        },
      );
      this.auth.forget(keyId);
      const row = await this.keys(trx).where('k.id', '=', keyId).executeTakeFirstOrThrow();
      return { apiKey: keyView(row), key: k.key };
    });
  }

  @Post(':keyId/revoke')
  @RequirePermission(MANAGE)
  @HttpCode(200)
  async revoke(@Param('keyId') id: string, @Ctx() ctx: RequestContext) {
    this.authz.requireFeature(ctx, 'api_access');
    this.authz.authorize(ctx, MANAGE, {});
    const keyId = parse(uuid, id);
    return this.db.run(ctx, async (trx) => {
      const current = await this.keys(trx).where('k.id', '=', keyId).executeTakeFirst();
      if (!current) throw notFound('API key');
      if (current.revoked_at) throw conflict('revoked', 'This key has already been revoked');
      await trx
        .updateTable('app.api_key')
        .set({ revoked_at: new Date() })
        .where('id', '=', keyId)
        .execute();
      await this.audit.record(
        trx,
        ctx,
        'api_keys.revoked',
        { type: 'api_key', id: keyId },
        {
          name: current.name,
        },
      );
      this.auth.forget(keyId);
      const row = await this.keys(trx).where('k.id', '=', keyId).executeTakeFirstOrThrow();
      return { apiKey: keyView(row) };
    });
  }

  private keys(trx: TenantTrx) {
    return trx
      .selectFrom('app.api_key as k')
      .innerJoin('app.role as r', 'r.id', 'k.role_id')
      .select([
        'k.id',
        'k.name',
        'k.role_id',
        'r.name as role_name',
        'k.scope_type',
        'k.branch_id',
        'k.key_prefix',
        sql<string[]>`k.ip_allowlist::text[]`.as('ip_allowlist'),
        'k.expires_at',
        'k.last_used_at',
        sql<string | null>`host(k.last_used_ip)`.as('last_used_ip'),
        'k.created_at',
        'k.revoked_at',
      ]);
  }

  /** The permissions a key with this role at this scope gets, and those it never gets. */
  private async grantsOf(trx: TenantTrx, roleId: string, branchId: string | null) {
    const role = await trx
      .selectFrom('app.role')
      .select(['id', 'enabled', 'allowed_scopes'])
      .where('id', '=', roleId)
      .executeTakeFirst();
    if (!role) throw notFound('Role');
    if (!role.enabled) throw conflict('role_disabled', 'This role is turned off');
    const scope = branchId ? 'branch' : 'tenant';
    if (!role.allowed_scopes.includes(scope))
      throw badRequest(
        'scope_not_allowed',
        branchId
          ? 'This role cannot be given for one branch'
          : 'This role cannot be given for the whole organisation',
      );
    if (branchId) {
      const branch = await trx
        .selectFrom('app.branch')
        .select(['id', 'archived_at'])
        .where('id', '=', branchId)
        .executeTakeFirst();
      if (!branch || branch.archived_at) throw notFound('Branch');
    }
    const keys = (
      await trx
        .selectFrom('app.role_permission')
        .select('permission_key')
        .where('role_id', '=', roleId)
        .execute()
    ).map((r) => r.permission_key);
    const usable = keys.filter((k) => getPermission(k)?.scopes.includes(scope));
    return {
      permissions: usable.filter((k) => !API_KEY_EXCLUDED.has(k)).sort(),
      excluded: usable.filter((k) => API_KEY_EXCLUDED.has(k)).sort(),
    };
  }
}

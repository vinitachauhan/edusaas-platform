import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { templateName, templatesFor, type OrgType } from '@edusaas/permissions';
import { AuditService } from '../audit/audit.service';
import { API_ENV, type ApiEnv } from '../env';
import { AccountsService } from '../identity/accounts.service';
import { DIRECTORY, type DirectoryClient } from '../infra/directory.client';
import { TenantDb } from '../tenancy/tenant-db.service';

export interface ProvisionTenantInput {
  name: string;
  subdomain: string;
  orgType: OrgType;
  country: string;
  timezone: string;
  currency: string;
  owner: { identifier: string; displayName: string };
  branchName?: string;
  /** Demo tenants (Sales/Onboarding) are flagged in the directory. */
  isDemo?: boolean;
  /** Staff member who created it from the Admin console, for the tenant's audit log. */
  provisionedBy?: { staffId: string; staffName: string };
}

export interface ProvisionedTenant {
  tenantId: string;
  branchId: string;
  ownerUserId: string;
  ownerMembershipId: string;
  roleIds: Record<string, string>;
}

/**
 * Creates a tenant (Flow 1 provisioning): reserve the subdomain globally, then
 * in one regional transaction create the tenant, its first branch, the default
 * roles for its org type and the owner's membership with the Org Owner role.
 * The Super Admin console (Phase 2) and self-serve signup (Phase 3) call this.
 */
@Injectable()
export class ProvisioningService {
  constructor(
    @Inject(API_ENV) private readonly env: ApiEnv,
    @Inject(DIRECTORY) private readonly directory: DirectoryClient,
    private readonly accounts: AccountsService,
    private readonly db: TenantDb,
    private readonly audit: AuditService,
  ) {}

  async provision(input: ProvisionTenantInput): Promise<ProvisionedTenant> {
    const tenantId = randomUUID();
    const subdomain = input.subdomain.toLowerCase();
    const ownerIdentifier = this.accounts.parseIdentifier(input.owner.identifier, input.country);
    await this.directory.reserveTenant({
      tenantId,
      region: this.env.REGION,
      subdomain,
      orgType: input.orgType,
      name: input.name,
      country: input.country,
      isDemo: input.isDemo ?? false,
    });
    try {
      const owner = await this.accounts.ensureAccount(ownerIdentifier, input.owner.displayName);
      const result = await this.db.runAsSystem(tenantId, async (trx) => {
        await trx
          .insertInto('app.tenant')
          .values({
            tenant_id: tenantId,
            name: input.name,
            subdomain,
            org_type: input.orgType,
            country: input.country,
            timezone: input.timezone,
            currency: input.currency,
          })
          .execute();
        const branch = await trx
          .insertInto('app.branch')
          .values({
            tenant_id: tenantId,
            name: input.branchName ?? (input.orgType === 'individual' ? 'Main' : 'Main campus'),
          })
          .returning('id')
          .executeTakeFirstOrThrow();

        const roleIds: Record<string, string> = {};
        for (const t of templatesFor(input.orgType)) {
          const role = await trx
            .insertInto('app.role')
            .values({
              tenant_id: tenantId,
              template_key: t.key,
              name: templateName(t, input.orgType),
              description: t.description,
              default_scope: t.defaultScope,
              allowed_scopes: [...t.allowedScopes],
              requires_mfa: !!t.requiresMfa,
            })
            .returning('id')
            .executeTakeFirstOrThrow();
          roleIds[t.key] = role.id;
          if (t.permissions.length) {
            await trx
              .insertInto('app.role_permission')
              .values(
                t.permissions.map((k) => ({
                  tenant_id: tenantId,
                  role_id: role.id,
                  permission_key: k,
                })),
              )
              .execute();
          }
        }

        const membership = await trx
          .insertInto('app.membership')
          .values({ tenant_id: tenantId, user_id: owner.userId, status: 'active' })
          .returning('id')
          .executeTakeFirstOrThrow();
        await trx
          .insertInto('app.role_assignment')
          .values({
            tenant_id: tenantId,
            membership_id: membership.id,
            role_id: roleIds.org_owner!,
            scope_type: 'tenant',
          })
          .execute();
        await this.audit.record(
          trx,
          null,
          'tenant.provisioned',
          { type: 'tenant', id: tenantId },
          {
            orgType: input.orgType,
            subdomain,
            region: this.env.REGION,
            roles: Object.keys(roleIds),
            isDemo: input.isDemo ?? false,
            ...(input.provisionedBy
              ? { staffId: input.provisionedBy.staffId, staffName: input.provisionedBy.staffName }
              : {}),
          },
        );
        return { branchId: branch.id, ownerMembershipId: membership.id, roleIds };
      });
      await this.directory.setTenantStatus(tenantId, 'active');
      return { tenantId, ownerUserId: owner.userId, ...result };
    } catch (e) {
      await this.directory.releaseTenant(tenantId).catch(() => undefined);
      throw e;
    }
  }
}

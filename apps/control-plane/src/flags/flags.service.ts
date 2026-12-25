import { Inject, Injectable } from '@nestjs/common';
import { notFound } from '@edusaas/http';
import { CONTROL_DB, type ControlDb } from '../infra/tokens';
import { evaluateFlag, type FlagDefinition } from './evaluate';

@Injectable()
export class FlagsService {
  constructor(@Inject(CONTROL_DB) private readonly db: ControlDb) {}

  async definitions(includeArchived = false): Promise<
    Array<
      FlagDefinition & {
        description: string;
        archivedAt: Date | null;
        rules: Array<FlagDefinition['rules'][number] & { id: string }>;
      }
    >
  > {
    const flags = await this.db
      .selectFrom('platform.feature_flag')
      .selectAll()
      .$if(!includeArchived, (q) => q.where('archived_at', 'is', null))
      .orderBy('key')
      .execute();
    const rules = await this.db
      .selectFrom('platform.feature_flag_rule')
      .select(['id', 'flag_key', 'kind', 'value', 'percent', 'enabled'])
      .orderBy('created_at')
      .execute();
    return flags.map((f) => ({
      key: f.key,
      description: f.description,
      defaultEnabled: f.default_enabled,
      archivedAt: f.archived_at,
      rules: rules
        .filter((r) => r.flag_key === f.key)
        .map((r) => ({
          id: r.id,
          kind: r.kind,
          value: r.value,
          percent: r.percent,
          enabled: r.enabled,
        })),
    }));
  }

  /** Every live flag, evaluated for one tenant. */
  async forTenant(tenantId: string): Promise<Record<string, boolean>> {
    const t = await this.db
      .selectFrom('platform.tenant_directory')
      .select(['tenant_id', 'plan_key', 'org_type'])
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst();
    if (!t) throw notFound('Organisation');
    const subject = { tenantId: t.tenant_id, planKey: t.plan_key, orgType: t.org_type };
    return Object.fromEntries(
      (await this.definitions()).map((f) => [f.key, evaluateFlag(f, subject)]),
    );
  }
}

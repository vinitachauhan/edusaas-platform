import { sql, type Kysely } from 'kysely';

/**
 * What each schema's tables must satisfy (IMPLEMENTATION_PLAN §4.2, ADR 0002).
 *   tenant: NOT NULL tenant_id + RLS enabled + forced + at least one policy
 *   user:   RLS enabled + forced + at least one policy (identity data, no tenant)
 *   exempt: control-plane and migration bookkeeping
 * A table in any other schema (including `public`) is a violation.
 */
export type SchemaRule = 'tenant' | 'user' | 'exempt';

export const SCHEMA_RULES: Record<string, SchemaRule> = {
  app: 'tenant',
  identity: 'user',
  platform: 'exempt',
  meta: 'exempt',
};

export interface RlsViolation {
  table: string;
  problems: string[];
}

interface Row {
  schema_name: string;
  table_name: string;
  rls_enabled: boolean;
  rls_forced: boolean;
  policy_count: number;
  has_tenant_id: boolean;
  tenant_id_not_null: boolean;
}

/** Release-blocker check. CI runs it on every database after migrating. */
export async function checkRls<DB>(
  db: Kysely<DB>,
  rules: Record<string, SchemaRule> = SCHEMA_RULES,
): Promise<RlsViolation[]> {
  const { rows } = await sql<Row>`
    select
      n.nspname as schema_name,
      n.nspname || '.' || c.relname as table_name,
      c.relrowsecurity as rls_enabled,
      c.relforcerowsecurity as rls_forced,
      (select count(*)::int from pg_policy p where p.polrelid = c.oid) as policy_count,
      a.attname is not null as has_tenant_id,
      coalesce(a.attnotnull, false) as tenant_id_not_null
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    left join pg_attribute a
      on a.attrelid = c.oid and a.attname = 'tenant_id' and not a.attisdropped
    where c.relkind in ('r', 'p')
      and n.nspname not in ('pg_catalog', 'information_schema')
      and n.nspname not like 'pg_toast%'
      and n.nspname not like 'pg_temp%'
    order by 2`.execute(db);

  const violations: RlsViolation[] = [];
  for (const r of rows) {
    const rule = rules[r.schema_name];
    const problems: string[] = [];
    if (rule === 'exempt') continue;
    if (rule === undefined) {
      problems.push(`schema "${r.schema_name}" has no isolation rule`);
    } else {
      if (rule === 'tenant') {
        if (!r.has_tenant_id) problems.push('missing tenant_id column');
        else if (!r.tenant_id_not_null) problems.push('tenant_id is nullable');
      }
      if (!r.rls_enabled) problems.push('row level security not enabled');
      if (!r.rls_forced) problems.push('row level security not forced');
      if (r.policy_count === 0) problems.push('no RLS policy');
    }
    if (problems.length) violations.push({ table: r.table_name, problems });
  }
  return violations;
}

export function formatViolations(v: RlsViolation[]): string {
  return v.map((x) => `  ✗ ${x.table}: ${x.problems.join('; ')}`).join('\n');
}

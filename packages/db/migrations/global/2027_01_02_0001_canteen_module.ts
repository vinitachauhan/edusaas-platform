import { sql, type Kysely } from 'kysely';

/**
 * Phase 14 in the control plane (ADR 0016): the canteen module joins the Enterprise
 * plan, as every Stage C module did (ADR 0005). Other plans get it by the Super Admin
 * editing the plan, which pushes enabled modules to the regions as today.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    update platform.plan set modules = array_append(modules, 'canteen')
     where key = 'enterprise' and not ('canteen' = any (modules))`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`update platform.plan set modules = array_remove(modules, 'canteen')`.execute(db);
}

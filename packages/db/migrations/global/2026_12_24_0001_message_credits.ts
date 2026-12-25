import { sql, type Kysely } from 'kysely';

/**
 * Phase 9 in the control plane (ADR 0011 section 5): buying SMS and WhatsApp credit packs.
 *   - quotes gain the `addon` purpose, with the one-time add-on and quantity bought
 *   - credit_grant records credits owed to a tenant (from a paid invoice, or granted
 *     by the Super Admin) until the tenant's region confirms it has them
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  const run = (q: ReturnType<typeof sql>) => q.execute(db);
  await run(sql`alter table platform.quote drop constraint quote_purpose_check`);
  await run(sql`alter table platform.quote add constraint quote_purpose_check
    check (purpose in ('purchase', 'upgrade', 'addon'))`);
  await run(
    sql`alter table platform.quote add column addon_key text references platform.addon (key)`,
  );
  await run(
    sql`alter table platform.quote add column addon_quantity int check (addon_quantity between 1 and 100)`,
  );
  await run(sql`alter table platform.quote add constraint quote_addon_check
    check ((purpose = 'addon') = (addon_key is not null and addon_quantity is not null))`);

  await run(sql`
    create table platform.credit_grant (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null references platform.billing_account (tenant_id) on delete cascade,
      channel text not null check (channel in ('sms', 'whatsapp')),
      amount int not null check (amount > 0),
      source text not null check (source in ('purchase', 'grant')),
      invoice_id uuid references platform.invoice (id),
      staff_id uuid references platform.staff (id) on delete set null,
      reason text check (length(reason) <= 500),
      created_at timestamptz not null default now(),
      pushed_at timestamptz,
      unique (invoice_id, channel),
      check ((source = 'purchase') = (invoice_id is not null))
    )`);
  await run(
    sql`create index credit_grant_unpushed_idx on platform.credit_grant (created_at) where pushed_at is null`,
  );
  await run(sql`grant select, insert, update on platform.credit_grant to edusaas_control`);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  const run = (q: ReturnType<typeof sql>) => q.execute(db);
  await run(sql`drop table platform.credit_grant`);
  await run(sql`delete from platform.quote where purpose = 'addon'`);
  await run(sql`alter table platform.quote drop constraint quote_addon_check`);
  await run(sql`alter table platform.quote drop column addon_quantity`);
  await run(sql`alter table platform.quote drop column addon_key`);
  await run(sql`alter table platform.quote drop constraint quote_purpose_check`);
  await run(sql`alter table platform.quote add constraint quote_purpose_check
    check (purpose in ('purchase', 'upgrade'))`);
}

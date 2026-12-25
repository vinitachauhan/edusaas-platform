import { sql, type Kysely } from 'kysely';

/**
 * Phase 3 in each region (ADR 0005):
 *   - the tenant's entitlements as pushed by the control plane: plan, features,
 *     limits, trial end, an upgrade prompt, and the push version (older pushes lose)
 *   - signup verification codes for an owner who may not have an account yet
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  const run = (q: ReturnType<typeof sql>) => q.execute(db);

  await run(sql`alter table app.tenant
    add column plan_key text,
    add column features text[],
    add column limits jsonb,
    add column trial_ends_at timestamptz,
    add column upgrade_required boolean not null default false,
    add column entitlements_version bigint not null default 0`);

  await run(sql`
    create table identity.signup_challenge (
      id uuid primary key default gen_random_uuid(),
      identifier_kind text not null check (identifier_kind in ('email', 'phone')),
      identifier_value text not null,
      code_hash text not null,
      attempts int not null default 0,
      expires_at timestamptz not null,
      consumed_at timestamptz,
      created_at timestamptz not null default now()
    )`);
  await run(
    sql`create index signup_challenge_identifier_idx on identity.signup_challenge (identifier_value, created_at)`,
  );
  await run(sql`alter table identity.signup_challenge enable row level security`);
  await run(sql`alter table identity.signup_challenge force row level security`);
  await run(
    sql`create policy auth_service on identity.signup_challenge to edusaas_auth using (true) with check (true)`,
  );
}

export async function down(db: Kysely<unknown>): Promise<void> {
  const run = (q: ReturnType<typeof sql>) => q.execute(db);
  await run(sql`drop table identity.signup_challenge`);
  await run(sql`alter table app.tenant
    drop column plan_key, drop column features, drop column limits, drop column trial_ends_at,
    drop column upgrade_required, drop column entitlements_version`);
}

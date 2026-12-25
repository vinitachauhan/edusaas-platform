import { sql, type Kysely } from 'kysely';

/**
 * Phase 2 in each region (ADR 0004):
 *   - passkeys (WebAuthn) and recovery codes as second factors, home region only
 *   - WebAuthn challenges for registration and sign-in
 *   - impersonation sessions: tied to one tenant, with a hard end time
 *   - platform staff as an audit actor (suspend/reactivate from the console)
 *   - the state a tenant was in before suspension, so reactivation restores it
 */
const NEW_IDENTITY_TABLES = ['passkey', 'recovery_code', 'webauthn_challenge'] as const;

export async function up(db: Kysely<unknown>): Promise<void> {
  const run = (q: ReturnType<typeof sql>) => q.execute(db);

  await run(sql`
    create table identity.passkey (
      id uuid primary key default gen_random_uuid(),
      user_id uuid not null references identity.user_account (id) on delete cascade,
      credential_id text not null unique,
      public_key bytea not null,
      counter bigint not null default 0,
      transports text[] not null default '{}',
      name text not null default 'Passkey' check (length(name) between 1 and 100),
      created_at timestamptz not null default now(),
      last_used_at timestamptz
    )`);
  await run(sql`create index passkey_user_idx on identity.passkey (user_id)`);

  await run(sql`
    create table identity.recovery_code (
      user_id uuid not null references identity.user_account (id) on delete cascade,
      code_hash text not null,
      used_at timestamptz,
      created_at timestamptz not null default now(),
      primary key (user_id, code_hash)
    )`);

  // A registration challenge belongs to a session; a sign-in challenge to a pending MFA challenge.
  await run(sql`
    create table identity.webauthn_challenge (
      id uuid primary key default gen_random_uuid(),
      user_id uuid not null references identity.user_account (id) on delete cascade,
      purpose text not null check (purpose in ('register', 'authenticate')),
      challenge text not null,
      mfa_challenge_id uuid references identity.mfa_challenge (id) on delete cascade,
      expires_at timestamptz not null,
      consumed_at timestamptz,
      created_at timestamptz not null default now()
    )`);

  for (const t of NEW_IDENTITY_TABLES) {
    await run(sql`alter table ${sql.raw(`identity.${t}`)} enable row level security`);
    await run(sql`alter table ${sql.raw(`identity.${t}`)} force row level security`);
    await run(
      sql`create policy auth_service on ${sql.raw(`identity.${t}`)} to edusaas_auth using (true) with check (true)`,
    );
  }

  // Impersonation: the staff member acts as the target user, in one tenant only, until ends.
  await run(sql`alter table identity.session
    add column impersonation_id uuid unique,
    add column impersonator_staff_id uuid,
    add column impersonator_name text,
    add column impersonation_ticket text,
    add column restricted_tenant_id uuid,
    add constraint session_impersonation_complete check (
      (impersonation_id is null) = (impersonator_staff_id is null)
      and (impersonation_id is null) = (restricted_tenant_id is null))`);

  await run(sql`alter table app.audit_log drop constraint audit_log_actor_type_check`);
  await run(sql`alter table app.audit_log add constraint audit_log_actor_type_check
    check (actor_type in ('user', 'impersonation', 'system', 'platform'))`);

  await run(sql`alter table app.tenant add column state_before_suspension text`);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  const run = (q: ReturnType<typeof sql>) => q.execute(db);
  await run(sql`alter table app.tenant drop column state_before_suspension`);
  await run(sql`alter table app.audit_log drop constraint audit_log_actor_type_check`);
  await run(sql`alter table app.audit_log add constraint audit_log_actor_type_check
    check (actor_type in ('user', 'impersonation', 'system'))`);
  await run(sql`alter table identity.session
    drop constraint session_impersonation_complete,
    drop column impersonation_id, drop column impersonator_staff_id, drop column impersonator_name,
    drop column impersonation_ticket, drop column restricted_tenant_id`);
  for (const t of [...NEW_IDENTITY_TABLES].reverse()) {
    await run(sql`drop table ${sql.raw(`identity.${t}`)}`);
  }
}

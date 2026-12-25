import { sql, type Kysely } from 'kysely';

/**
 * Global identity directory and tenant directory (IMPLEMENTATION_PLAN D4, D5).
 * No PII: identifiers are stored only as HMACs; names, emails and phones stay
 * in the regions.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table platform.person (
      id uuid primary key default gen_random_uuid(),
      home_region text not null check (home_region in ('in', 'us')),
      created_at timestamptz not null default now()
    )`.execute(db);

  await sql`
    create table platform.person_identifier (
      identifier_hmac text primary key check (identifier_hmac ~ '^[0-9a-f]{64}$'),
      person_id uuid not null references platform.person (id) on delete cascade,
      kind text not null check (kind in ('email', 'phone')),
      created_at timestamptz not null default now()
    )`.execute(db);
  await sql`create index person_identifier_person_idx on platform.person_identifier (person_id)`.execute(
    db,
  );

  // Regions where the person has an account (one linked account per region).
  await sql`
    create table platform.person_region (
      person_id uuid not null references platform.person (id) on delete cascade,
      region text not null check (region in ('in', 'us')),
      created_at timestamptz not null default now(),
      primary key (person_id, region)
    )`.execute(db);

  await sql`
    create table platform.tenant_directory (
      tenant_id uuid primary key,
      region text not null check (region in ('in', 'us')),
      placement text not null default 'shared'
        check (placement in ('shared', 'dedicated_schema', 'dedicated_db')),
      subdomain text not null unique check (subdomain ~ '^[a-z0-9]([a-z0-9-]{1,61}[a-z0-9])?$'),
      custom_domain text unique,
      org_type text not null,
      status text not null default 'provisioning'
        check (status in ('provisioning', 'active', 'suspended', 'deleted')),
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    )`.execute(db);

  // Login session at the auth edge; used to mint per-region assertions.
  await sql`
    create table platform.edge_session (
      id uuid primary key default gen_random_uuid(),
      person_id uuid not null references platform.person (id) on delete cascade,
      token_hash text not null unique,
      amr text[] not null,
      user_agent text,
      ip inet,
      created_at timestamptz not null default now(),
      last_seen_at timestamptz not null default now(),
      expires_at timestamptz not null,
      revoked_at timestamptz
    )`.execute(db);
  await sql`create index edge_session_person_idx on platform.edge_session (person_id) where revoked_at is null`.execute(
    db,
  );
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop table platform.edge_session`.execute(db);
  await sql`drop table platform.tenant_directory`.execute(db);
  await sql`drop table platform.person_region`.execute(db);
  await sql`drop table platform.person_identifier`.execute(db);
  await sql`drop table platform.person`.execute(db);
}

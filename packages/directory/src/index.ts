import { sql, type Kysely, type Transaction } from 'kysely';

/**
 * Control-plane directory (global database, schema `platform`). Holds no PII:
 * people are UUIDs, identifiers are HMACs (IMPLEMENTATION_PLAN D4, D5).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = Kysely<any> | Transaction<any>;

export type RegionCode = 'in' | 'us';

export interface IdentifierRef {
  kind: 'email' | 'phone';
  hmac: string;
}

export interface PersonRecord {
  personId: string;
  homeRegion: RegionCode;
  regions: RegionCode[];
}

export class IdentifierConflictError extends Error {
  constructor() {
    super('These identifiers belong to different people');
    this.name = 'IdentifierConflictError';
  }
}

export async function findPersonByIdentifier(db: Db, hmac: string): Promise<PersonRecord | null> {
  const { rows } = await sql<{ person_id: string; home_region: RegionCode; regions: RegionCode[] }>`
    select p.id as person_id, p.home_region,
           coalesce(array_agg(r.region order by r.region) filter (where r.region is not null), '{}') as regions
    from platform.person_identifier i
    join platform.person p on p.id = i.person_id
    left join platform.person_region r on r.person_id = p.id
    where i.identifier_hmac = ${hmac}
    group by p.id, p.home_region`.execute(db);
  const r = rows[0];
  return r ? { personId: r.person_id, homeRegion: r.home_region, regions: r.regions } : null;
}

export async function getPerson(db: Db, personId: string): Promise<PersonRecord | null> {
  const { rows } = await sql<{ home_region: RegionCode; regions: RegionCode[] }>`
    select p.home_region,
           coalesce(array_agg(r.region order by r.region) filter (where r.region is not null), '{}') as regions
    from platform.person p left join platform.person_region r on r.person_id = p.id
    where p.id = ${personId} group by p.id, p.home_region`.execute(db);
  const r = rows[0];
  return r ? { personId, homeRegion: r.home_region, regions: r.regions } : null;
}

/**
 * Finds the person owning any of the identifiers, or creates one whose home is
 * `region`; attaches every identifier and records that the person has an
 * account in `region`. Fails if the identifiers point at two different people.
 */
export async function resolveOrCreatePerson(
  db: Kysely<any>, // eslint-disable-line @typescript-eslint/no-explicit-any
  identifiers: readonly IdentifierRef[],
  region: RegionCode,
): Promise<PersonRecord & { created: boolean }> {
  if (identifiers.length === 0) throw new Error('At least one identifier is required');
  return db.transaction().execute(async (trx) => {
    // Serialise on the identifiers so two concurrent invites cannot create two people.
    for (const id of [...identifiers].sort((x, y) => x.hmac.localeCompare(y.hmac))) {
      await sql`select pg_advisory_xact_lock(hashtextextended(${`person:${id.hmac}`}, 0))`.execute(
        trx,
      );
    }
    const { rows } = await sql<{ person_id: string }>`
      select distinct person_id from platform.person_identifier
      where identifier_hmac in (${sql.join(identifiers.map((i) => i.hmac))})`.execute(trx);
    if (rows.length > 1) throw new IdentifierConflictError();

    let personId = rows[0]?.person_id;
    const created = !personId;
    if (!personId) {
      personId = (
        await sql<{
          id: string;
        }>`insert into platform.person (home_region) values (${region}) returning id`.execute(trx)
      ).rows[0]!.id;
    }
    for (const i of identifiers) {
      await sql`insert into platform.person_identifier (identifier_hmac, person_id, kind)
        values (${i.hmac}, ${personId}, ${i.kind}) on conflict (identifier_hmac) do nothing`.execute(
        trx,
      );
    }
    await sql`insert into platform.person_region (person_id, region) values (${personId}, ${region})
      on conflict do nothing`.execute(trx);
    const person = (await getPerson(trx, personId))!;
    return { ...person, created };
  });
}

// ------------------------------------------------------------------ tenants

export interface TenantDirectoryEntry {
  tenantId: string;
  region: RegionCode;
  subdomain: string;
  orgType: string;
  status: 'provisioning' | 'active' | 'suspended' | 'deleted';
  /** Console listing fields (no personal data). */
  name?: string | null;
  country?: string | null;
  isDemo?: boolean;
}

export class SubdomainTakenError extends Error {
  constructor(subdomain: string) {
    super(`Subdomain "${subdomain}" is already taken`);
    this.name = 'SubdomainTakenError';
  }
}

/** Reserves the subdomain globally (status provisioning). Step one of Flow 1 provisioning. */
export async function reserveTenant(
  db: Db,
  entry: Omit<TenantDirectoryEntry, 'status'>,
): Promise<void> {
  const r =
    await sql`insert into platform.tenant_directory (tenant_id, region, subdomain, org_type, status, name, country, is_demo)
    values (${entry.tenantId}, ${entry.region}, ${entry.subdomain}, ${entry.orgType}, 'provisioning',
            ${entry.name ?? null}, ${entry.country ?? null}, ${entry.isDemo ?? false})
    on conflict (subdomain) do nothing`.execute(db);
  if (Number(r.numAffectedRows) === 0) throw new SubdomainTakenError(entry.subdomain);
}

export async function setTenantStatus(
  db: Db,
  tenantId: string,
  status: TenantDirectoryEntry['status'],
): Promise<void> {
  await sql`update platform.tenant_directory set status = ${status}, updated_at = now() where tenant_id = ${tenantId}`.execute(
    db,
  );
}

/** Removes a reservation whose regional provisioning failed. */
export async function releaseTenant(db: Db, tenantId: string): Promise<void> {
  await sql`delete from platform.tenant_directory where tenant_id = ${tenantId} and status = 'provisioning'`.execute(
    db,
  );
}

export async function findTenantBySubdomain(
  db: Db,
  subdomain: string,
): Promise<TenantDirectoryEntry | null> {
  const { rows } = await sql<{
    tenant_id: string;
    region: RegionCode;
    subdomain: string;
    org_type: string;
    status: TenantDirectoryEntry['status'];
  }>`
    select tenant_id, region, subdomain, org_type, status from platform.tenant_directory where subdomain = ${subdomain.toLowerCase()}`.execute(
    db,
  );
  const r = rows[0];
  return r
    ? {
        tenantId: r.tenant_id,
        region: r.region,
        subdomain: r.subdomain,
        orgType: r.org_type,
        status: r.status,
      }
    : null;
}

// ------------------------------------------------------------------ edge sessions

export interface EdgeSession {
  id: string;
  personId: string;
  amr: string[];
  expiresAt: Date;
}

export async function createEdgeSession(
  db: Db,
  s: {
    personId: string;
    tokenHash: string;
    amr: string[];
    ttlSeconds: number;
    userAgent?: string | null;
    ip?: string | null;
  },
): Promise<EdgeSession> {
  const { rows } = await sql<{ id: string; expires_at: Date }>`
    insert into platform.edge_session (person_id, token_hash, amr, user_agent, ip, expires_at)
    values (${s.personId}, ${s.tokenHash}, ${s.amr}, ${s.userAgent ?? null}, ${s.ip ?? null},
            now() + make_interval(secs => ${s.ttlSeconds}))
    returning id, expires_at`.execute(db);
  return { id: rows[0]!.id, personId: s.personId, amr: s.amr, expiresAt: rows[0]!.expires_at };
}

/** Returns the live session for a token hash and refreshes last_seen_at. */
export async function useEdgeSession(db: Db, tokenHash: string): Promise<EdgeSession | null> {
  const { rows } = await sql<{ id: string; person_id: string; amr: string[]; expires_at: Date }>`
    update platform.edge_session set last_seen_at = now()
    where token_hash = ${tokenHash} and revoked_at is null and expires_at > now()
    returning id, person_id, amr, expires_at`.execute(db);
  const r = rows[0];
  return r ? { id: r.id, personId: r.person_id, amr: r.amr, expiresAt: r.expires_at } : null;
}

export async function revokeEdgeSession(db: Db, tokenHash: string): Promise<void> {
  await sql`update platform.edge_session set revoked_at = now() where token_hash = ${tokenHash} and revoked_at is null`.execute(
    db,
  );
}

// ─── Google/Microsoft sign-in at the edge (ADR 0004) ─────────────────────────

export interface SsoStateRecord {
  provider: 'google' | 'microsoft';
  nonce: string;
  codeVerifier: string;
  returnTo: string | null;
}

export async function saveSsoState(
  db: Db,
  stateHash: string,
  s: SsoStateRecord,
  ttlSeconds: number,
): Promise<void> {
  await sql`delete from platform.sso_state where expires_at < now()`.execute(db);
  await sql`
    insert into platform.sso_state (state_hash, provider, nonce, code_verifier, return_to, expires_at)
    values (${stateHash}, ${s.provider}, ${s.nonce}, ${s.codeVerifier}, ${s.returnTo},
            now() + make_interval(secs => ${ttlSeconds}))`.execute(db);
}

/** One use: the row is deleted whether or not it has expired. */
export async function takeSsoState(db: Db, stateHash: string): Promise<SsoStateRecord | null> {
  const { rows } = await sql<{
    provider: 'google' | 'microsoft';
    nonce: string;
    code_verifier: string;
    return_to: string | null;
    live: boolean;
  }>`
    delete from platform.sso_state where state_hash = ${stateHash}
    returning provider, nonce, code_verifier, return_to, expires_at > now() as live`.execute(db);
  const r = rows[0];
  if (!r?.live) return null;
  return {
    provider: r.provider,
    nonce: r.nonce,
    codeVerifier: r.code_verifier,
    returnTo: r.return_to,
  };
}

export type SsoBindResult =
  | { status: 'ok'; person: PersonRecord }
  | { status: 'no_account' }
  | { status: 'subject_mismatch' };

/**
 * Finds the person for a provider identity. A subject seen before maps to its
 * person. A new subject is bound to the person owning the verified email, unless
 * that person is already bound to a different subject of the same provider.
 */
export async function resolveSsoPerson(
  db: Db,
  provider: 'google' | 'microsoft',
  subjectHmac: string,
  emailHmac: string,
): Promise<SsoBindResult> {
  const bound = await sql<{ person_id: string }>`
    select person_id from platform.person_sso
    where provider = ${provider} and subject_hmac = ${subjectHmac}`.execute(db);
  if (bound.rows[0]) {
    const person = await getPerson(db, bound.rows[0].person_id);
    return person ? { status: 'ok', person } : { status: 'no_account' };
  }
  const person = await findPersonByIdentifier(db, emailHmac);
  if (!person) return { status: 'no_account' };
  const other = await sql`
    select 1 from platform.person_sso where provider = ${provider} and person_id = ${person.personId}`.execute(
    db,
  );
  if (other.rows.length) return { status: 'subject_mismatch' };
  await sql`
    insert into platform.person_sso (provider, subject_hmac, person_id)
    values (${provider}, ${subjectHmac}, ${person.personId})
    on conflict do nothing`.execute(db);
  return { status: 'ok', person };
}

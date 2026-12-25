import { sql } from 'kysely';
import { NON_STAFF_TEMPLATES } from '../billing/plan-limits';
import type { TenantTrx } from '../tenancy/tenant-db.service';

/** Holds the org_owner template role in this tenant (owners see all the tenant's help requests). */
export async function isOwner(trx: TenantTrx, membershipId: string): Promise<boolean> {
  const r = await trx
    .selectFrom('app.role_assignment as a')
    .innerJoin('app.role as r', 'r.id', 'a.role_id')
    .select('a.id')
    .where('a.membership_id', '=', membershipId)
    .where('r.template_key', '=', 'org_owner')
    .where('r.enabled', '=', true)
    .executeTakeFirst();
  return !!r;
}

/** Active owners with their contact details (announcement email, data-request notices). */
export function owners(trx: TenantTrx) {
  return trx
    .selectFrom('app.membership as m')
    .innerJoin('identity.user_account as u', 'u.id', 'm.user_id')
    .innerJoin('app.role_assignment as a', 'a.membership_id', 'm.id')
    .innerJoin('app.role as r', 'r.id', 'a.role_id')
    .select(['u.id', 'u.display_name', 'u.email', 'u.phone'])
    .distinct()
    .where('m.status', '=', 'active')
    .where('u.status', '=', 'active')
    .where('r.template_key', '=', 'org_owner')
    .execute();
}

/** Member and staff counts and the owner's name: no other personal data (support context panel). */
export async function supportCounts(trx: TenantTrx) {
  const { rows } = await sql<{ members: string; staff: string }>`
    select
      (select count(*) from app.membership where status = 'active') as members,
      (select count(distinct m.id) from app.membership m
         join app.role_assignment a on a.membership_id = m.id
         join app.role r on r.id = a.role_id
        where m.status = 'active'
          and (r.template_key is null or r.template_key not in (${sql.join([...NON_STAFF_TEMPLATES])}))) as staff`.execute(
    trx,
  );
  return { members: Number(rows[0]!.members), staff: Number(rows[0]!.staff) };
}

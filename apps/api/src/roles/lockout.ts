import { sql } from 'kysely';
import { conflict } from '../common/errors';
import type { TenantTrx } from '../tenancy/tenant-db.service';

/**
 * Refuses a change that would leave the organisation with nobody who can manage
 * roles and members at tenant scope (an Org Owner could otherwise lock everyone out).
 * Call inside the same transaction, after the change.
 */
export async function assertNotLockedOut(trx: TenantTrx): Promise<void> {
  const { rows } = await sql<{ n: number }>`
    select count(*)::int as n from (
      select m.id
      from app.membership m
      join app.role_assignment ra on ra.membership_id = m.id and ra.scope_type = 'tenant'
      join app.role r on r.id = ra.role_id and r.enabled
      join app.role_permission rp on rp.role_id = r.id and rp.permission_key in ('roles.manage', 'members.manage')
      where m.status = 'active'
      group by m.id
      having count(distinct rp.permission_key) = 2
    ) admins`.execute(trx);
  if ((rows[0]?.n ?? 0) === 0) {
    throw conflict(
      'would_lock_out',
      'At least one active member must keep the ability to manage roles and members for the whole organisation',
    );
  }
}

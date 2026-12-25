import { z } from '@edusaas/config';
import { AUDIENCE_KINDS } from '@edusaas/domain';
import { uuid } from '../common/validation';
import type { TenantTrx } from '../tenancy/tenant-db.service';

export const audienceSchema = z.array(z.enum(AUDIENCE_KINDS)).max(3).default([]);
export const placeSchema = {
  branchId: uuid.nullable().optional(),
  groupId: uuid.nullable().optional(),
};
export const channelSchema = z.enum(['in_app', 'push', 'email', 'sms', 'whatsapp']);
export const isoDateTime = z.string().datetime({ offset: true });

/** The signed-in person's display name, for authorship shown to readers. */
export async function displayName(trx: TenantTrx, userId: string): Promise<string> {
  const u = await trx
    .selectFrom('identity.user_account')
    .select('display_name')
    .where('id', '=', userId)
    .executeTakeFirst();
  return u?.display_name ?? 'Someone';
}

export const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

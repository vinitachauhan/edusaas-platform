import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import type { RequestContext } from '../common/request-context';
import type { TenantTrx } from '../tenancy/tenant-db.service';

/**
 * Writes to the tenant's hash-chained audit log, in the same transaction as the
 * change it describes (so a rolled-back change leaves no entry, and no change
 * happens without one).
 */
@Injectable()
export class AuditService {
  async record(
    trx: TenantTrx,
    ctx: RequestContext | null,
    action: string,
    target: { type: string; id: string } | null,
    metadata: Record<string, unknown> = {},
  ): Promise<void> {
    const imp = ctx?.session?.impersonation;
    if (imp)
      metadata = {
        ...metadata,
        impersonation: {
          id: imp.id,
          staffId: imp.staffId,
          staffName: imp.staffName,
          ticketRef: imp.ticketRef,
        },
      };
    const device = ctx?.session?.device;
    if (device) metadata = { ...metadata, device: { id: device.id, name: device.name } };
    const apiKey = ctx?.session?.apiKey;
    if (apiKey) metadata = { ...metadata, apiKey: { id: apiKey.id, name: apiKey.name } };
    // A device or key has no membership: the entry names it as the actor (its actor_type).
    const membershipId = device || apiKey ? null : (ctx?.member?.membershipId ?? null);
    await sql`select app.append_audit(${action}, ${target?.type ?? null}, ${target?.id ?? null},
      ${JSON.stringify(metadata)}::jsonb, ${ctx?.ip ?? null}::inet, ${membershipId}::uuid)`.execute(
      trx,
    );
  }
}

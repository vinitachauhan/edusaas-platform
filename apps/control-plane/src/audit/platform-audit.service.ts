import { Inject, Injectable } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import type { GlobalDatabase } from '@edusaas/db';
import type { StaffContext } from '../infra/staff.guard';
import { CONTROL_DB, type ControlDb } from '../infra/tokens';

export interface AuditEntry {
  action: string;
  target?: { type: string; id: string };
  tenantId?: string | null;
  metadata?: Record<string, unknown>;
}

/** The platform audit log: one hash chain, appended only through platform.append_audit. */
@Injectable()
export class PlatformAudit {
  constructor(@Inject(CONTROL_DB) private readonly db: ControlDb) {}

  async record(
    actor: Pick<StaffContext, 'staffId' | 'email' | 'ip'> | null,
    e: AuditEntry,
    trx?: Transaction<GlobalDatabase>,
  ): Promise<void> {
    await sql`select platform.append_audit(
      ${actor ? 'staff' : 'system'}, ${actor?.staffId ?? null}::uuid, ${actor?.email ?? 'system'},
      ${e.action}, ${e.target?.type ?? null}, ${e.target?.id ?? null}, ${e.tenantId ?? null}::uuid,
      ${JSON.stringify(e.metadata ?? {})}::jsonb, ${actor?.ip ?? null}::inet)`.execute(
      trx ?? this.db,
    );
  }

  /** The first broken sequence number, or null when the whole chain verifies. */
  async verify(): Promise<string | null> {
    const { rows } = await sql<{
      broken: string | null;
    }>`select platform.verify_audit_chain() as broken`.execute(this.db);
    return rows[0]?.broken ?? null;
  }
}

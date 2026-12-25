import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Transaction } from 'kysely';
import type { GlobalDatabase } from '@edusaas/db';
import { badRequest, notFound } from '@edusaas/http';
import { PlatformAudit } from '../audit/platform-audit.service';
import { RegionClient } from '../infra/region.client';
import type { StaffContext } from '../infra/staff.guard';
import { CONTROL_DB, type ControlDb } from '../infra/tokens';

type Trx = Transaction<GlobalDatabase>;
export type CreditChannel = 'sms' | 'whatsapp';
const CHANNELS: readonly CreditChannel[] = ['sms', 'whatsapp'];

/**
 * Messaging credits owed to tenants (ADR 0011 §5). A paid credit-pack invoice or a
 * Super Admin grant writes a `credit_grant`; pushing it to the tenant's region is
 * idempotent there (keyed by the grant id), so a retry never adds twice. Unpushed
 * grants are retried by the billing clock.
 */
@Injectable()
export class CreditGrantsService {
  private readonly logger = new Logger('CreditGrants');

  constructor(
    @Inject(CONTROL_DB) private readonly db: ControlDb,
    private readonly regions: RegionClient,
    private readonly audit: PlatformAudit,
  ) {}

  /** Inside the settling transaction: the credits a paid add-on invoice buys. */
  async fromInvoice(trx: Trx, invoice: { id: string; tenant_id: string; quote_id: string | null }) {
    if (!invoice.quote_id) return 0;
    const q = await trx
      .selectFrom('platform.quote as q')
      .innerJoin('platform.addon as a', 'a.key', 'q.addon_key')
      .select(['q.addon_quantity', 'a.grants'])
      .where('q.id', '=', invoice.quote_id)
      .executeTakeFirst();
    if (!q?.addon_quantity) return 0;
    const credits = ((q.grants as { credits?: Record<string, number> } | null)?.credits ??
      {}) as Record<string, number>;
    let n = 0;
    for (const channel of CHANNELS) {
      const per = credits[channel];
      if (!per || per <= 0) continue;
      await trx
        .insertInto('platform.credit_grant')
        .values({
          tenant_id: invoice.tenant_id,
          channel,
          amount: per * q.addon_quantity,
          source: 'purchase',
          invoice_id: invoice.id,
        })
        .onConflict((oc) => oc.columns(['invoice_id', 'channel']).doNothing())
        .execute();
      n++;
    }
    return n;
  }

  /** A Super Admin grant (goodwill, testing, a sales deal), audited. */
  async grant(
    tenantId: string,
    channel: CreditChannel,
    amount: number,
    reason: string,
    me: StaffContext,
  ) {
    const acc = await this.db
      .selectFrom('platform.billing_account')
      .select('tenant_id')
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst();
    if (!acc) throw notFound('Organisation');
    if (!reason.trim()) throw badRequest('reason_required', 'Give a reason');
    const g = await this.db
      .insertInto('platform.credit_grant')
      .values({
        tenant_id: tenantId,
        channel,
        amount,
        source: 'grant',
        staff_id: me.staffId,
        reason: reason.trim(),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await this.audit.record(me, {
      action: 'billing.credits_granted',
      target: { type: 'tenant', id: tenantId },
      tenantId,
      metadata: { channel, amount, reason: reason.trim(), grantId: g.id },
    });
    const pushed = await this.push(tenantId);
    return { id: g.id, pushed: pushed > 0 };
  }

  async list(tenantId: string) {
    return this.db
      .selectFrom('platform.credit_grant')
      .select([
        'id',
        'channel',
        'amount',
        'source',
        'invoice_id',
        'reason',
        'created_at',
        'pushed_at',
      ])
      .where('tenant_id', '=', tenantId)
      .orderBy('created_at', 'desc')
      .limit(100)
      .execute();
  }

  /** Pushes unpushed grants (one tenant, or all). Returns how many reached their region. */
  async push(tenantId?: string): Promise<number> {
    let q = this.db
      .selectFrom('platform.credit_grant as g')
      .innerJoin('platform.billing_account as b', 'b.tenant_id', 'g.tenant_id')
      .select(['g.id', 'g.tenant_id', 'g.channel', 'g.amount', 'g.source', 'g.reason', 'b.region'])
      .where('g.pushed_at', 'is', null)
      .orderBy('g.created_at')
      .limit(200);
    if (tenantId) q = q.where('g.tenant_id', '=', tenantId);
    let ok = 0;
    for (const g of await q.execute()) {
      try {
        await this.regions.call(
          g.region,
          'POST',
          `/internal/v1/platform/tenants/${g.tenant_id}/credits`,
          {
            channel: g.channel,
            amount: g.amount,
            reason: g.source,
            ref: `grant:${g.id}`,
            ...(g.reason ? { note: g.reason.slice(0, 500) } : {}),
          },
        );
        await this.db
          .updateTable('platform.credit_grant')
          .set({ pushed_at: new Date() })
          .where('id', '=', g.id)
          .execute();
        ok++;
      } catch (e) {
        this.logger.warn(
          `Credit grant ${g.id} not pushed yet; the billing clock retries: ${(e as Error).message}`,
        );
      }
    }
    return ok;
  }
}

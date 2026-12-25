import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import type { CreditChannel } from '@edusaas/db';
import type { TenantTrx } from '../tenancy/tenant-db.service';

/**
 * SMS and WhatsApp credits (ADR 0011 §5). A balance row per channel with
 * `check (balance >= 0)`; every change is a credit_txn row with the balance after it.
 * Taking credits is one conditional update, so concurrent senders can never go
 * below zero: the update matches no row when there is not enough.
 */
@Injectable()
export class CreditsService {
  async balances(trx: TenantTrx): Promise<Record<CreditChannel, number>> {
    const rows = await trx
      .selectFrom('app.message_credit')
      .select(['channel', 'balance'])
      .execute();
    const out: Record<CreditChannel, number> = { sms: 0, whatsapp: 0 };
    for (const r of rows) out[r.channel] = Number(r.balance);
    return out;
  }

  /** Takes `n` credits for one message, or returns null (and takes nothing) when short. */
  async take(
    trx: TenantTrx,
    tenantId: string,
    channel: CreditChannel,
    n: number,
    notificationId: string,
  ): Promise<number | null> {
    if (n <= 0) return (await this.balances(trx))[channel];
    const row = await trx
      .updateTable('app.message_credit')
      .set({ balance: sql`balance - ${n}::bigint`, updated_at: new Date() })
      .where('channel', '=', channel)
      .where('balance', '>=', String(n))
      .returning('balance')
      .executeTakeFirst();
    if (!row) return null;
    const after = Number(row.balance);
    await trx
      .insertInto('app.credit_txn')
      .values({
        tenant_id: tenantId,
        channel,
        delta: -n,
        balance_after: after,
        reason: 'send',
        notification_id: notificationId,
      })
      .execute();
    return after;
  }

  /** Gives back credits taken for a message the provider did not accept. */
  async refund(
    trx: TenantTrx,
    tenantId: string,
    channel: CreditChannel,
    n: number,
    notificationId: string,
  ): Promise<void> {
    if (n <= 0) return;
    const row = await trx
      .updateTable('app.message_credit')
      .set({ balance: sql`balance + ${n}::bigint`, updated_at: new Date() })
      .where('channel', '=', channel)
      .returning('balance')
      .executeTakeFirstOrThrow();
    await trx
      .insertInto('app.credit_txn')
      .values({
        tenant_id: tenantId,
        channel,
        delta: n,
        balance_after: Number(row.balance),
        reason: 'refund',
        notification_id: notificationId,
      })
      .execute();
  }

  /**
   * Adds purchased or granted credits once per reference (an invoice id, a grant id):
   * a repeated push returns the existing result and adds nothing.
   */
  async add(
    trx: TenantTrx,
    tenantId: string,
    input: {
      channel: CreditChannel;
      amount: number;
      reason: 'purchase' | 'grant' | 'adjustment';
      ref: string;
      note?: string | null;
    },
  ): Promise<{ added: boolean; balance: number }> {
    if (input.reason !== 'adjustment') {
      const seen = await trx
        .selectFrom('app.credit_txn')
        .select('id')
        .where('channel', '=', input.channel)
        .where('ref', '=', input.ref)
        .where('reason', '=', input.reason)
        .executeTakeFirst();
      if (seen) return { added: false, balance: (await this.balances(trx))[input.channel] };
    }
    await trx
      .insertInto('app.message_credit')
      .values({ tenant_id: tenantId, channel: input.channel, balance: 0, updated_at: new Date() })
      .onConflict((oc) => oc.columns(['tenant_id', 'channel']).doNothing())
      .execute();
    const row = await trx
      .updateTable('app.message_credit')
      .set({
        balance: sql`balance + ${input.amount}::bigint`,
        updated_at: new Date(),
        // A top-up re-arms the low-balance warning.
        ...(input.amount > 0 ? { warned_on: null } : {}),
      })
      .where('channel', '=', input.channel)
      .returning('balance')
      .executeTakeFirstOrThrow();
    await trx
      .insertInto('app.credit_txn')
      .values({
        tenant_id: tenantId,
        channel: input.channel,
        delta: input.amount,
        balance_after: Number(row.balance),
        reason: input.reason,
        ref: input.ref,
        note: input.note ?? null,
      })
      .execute();
    return { added: true, balance: Number(row.balance) };
  }

  /** Marks today's low-balance warning as sent; true only for the first caller of the day. */
  async claimWarning(trx: TenantTrx, channel: CreditChannel, today: string): Promise<boolean> {
    const r = await trx
      .updateTable('app.message_credit')
      .set({ warned_on: today })
      .where('channel', '=', channel)
      .where((eb) => eb.or([eb('warned_on', 'is', null), eb('warned_on', '<', today)]))
      .executeTakeFirst();
    return Number(r.numUpdatedRows) > 0;
  }
}

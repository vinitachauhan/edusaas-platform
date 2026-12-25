import { Inject, Injectable } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import {
  convertToUsd,
  financialYear,
  formatDocumentNumber,
  type PriceLine,
  type TaxLine,
  validateGstInvoice,
  mulDivRound,
} from '@edusaas/billing';
import type { GlobalDatabase, PartySnapshot } from '@edusaas/db';
import { AppError, badRequest, conflict, notFound } from '@edusaas/http';
import { CONTROL_DB, type ControlDb } from '../infra/tokens';
import { big, CatalogueService } from './catalogue.service';
import type { LockedRate } from './fx.service';
import { type Regime, TaxService } from './tax.service';

type Trx = Transaction<GlobalDatabase>;

export interface NewInvoice {
  tenantId: string;
  subscriptionId: string | null;
  kind: 'purchase' | 'renewal' | 'upgrade' | 'addon';
  lines: PriceLine[];
  rate: LockedRate;
  periodStart: Date | null;
  periodEnd: Date | null;
  planKey: string | null;
  cycle: 'monthly' | 'annual' | null;
  students: number | null;
  quoteId?: string | null;
  dueAt?: Date | null;
}

export interface InvoiceView {
  id: string;
  tenantId: string;
  number: string | null;
  kind: string;
  status: string;
  currency: string;
  fxRate: string;
  fxRateDate: string | null;
  fxSource: string | null;
  periodStart: Date | null;
  periodEnd: Date | null;
  planKey: string | null;
  cycle: string | null;
  students: number | null;
  regime: string;
  placeOfSupply: string | null;
  sac: string | null;
  supplier: PartySnapshot;
  customer: PartySnapshot;
  notes: string[];
  lines: Array<{
    kind: string;
    code: string;
    description: string;
    quantity: number;
    unitMinor: string;
    amountMinor: string;
    unitUsdMinor: string | null;
  }>;
  taxes: Array<{ kind: string; rateBp: number; amountMinor: string; label: string }>;
  subtotalMinor: string;
  discountMinor: string;
  taxableMinor: string;
  taxMinor: string;
  totalMinor: string;
  usdTotalMinor: string;
  amountPaidMinor: string;
  amountCreditedMinor: string;
  amountDueMinor: string;
  issuedAt: Date | null;
  dueAt: Date | null;
  paidAt: Date | null;
  createdAt: Date;
  creditNotes: Array<{
    id: string;
    number: string;
    reason: string;
    totalMinor: string;
    status: string;
    issuedAt: Date;
  }>;
}

const toGstDoc = (inv: {
  number: string;
  issuedAt: Date;
  regime: Regime;
  currency: string;
  supplier: PartySnapshot;
  customer: PartySnapshot;
  placeOfSupply: string | null;
  sac: string | null;
  lines: Array<{ description: string; quantity: number; unitMinor: bigint; amountMinor: bigint }>;
  taxableMinor: bigint;
  taxLines: TaxLine[];
  totalMinor: bigint;
}) => ({
  number: inv.number,
  issuedAt: inv.issuedAt,
  regime: inv.regime,
  currency: inv.currency,
  supplier: { ...inv.supplier, gstin: inv.supplier.gstin ?? null },
  customer: inv.customer,
  placeOfSupply: inv.placeOfSupply ?? '',
  sac: inv.sac ?? '',
  lines: inv.lines,
  taxableMinor: inv.taxableMinor,
  taxLines: inv.taxLines,
  totalMinor: inv.totalMinor,
  lutArn: inv.supplier.lutArn ?? null,
});

/** Invoices and credit notes (ADR 0005 §6): snapshots, gap-free numbers, GST validation. */
@Injectable()
export class InvoiceService {
  constructor(
    @Inject(CONTROL_DB) private readonly db: ControlDb,
    private readonly catalogue: CatalogueService,
    private readonly tax: TaxService,
  ) {}

  /** Creates a draft (no number yet): purchases and upgrades are issued when paid. */
  async createDraft(trx: Trx, n: NewInvoice): Promise<string> {
    const account = await trx
      .selectFrom('platform.billing_account')
      .selectAll()
      .where('tenant_id', '=', n.tenantId)
      .executeTakeFirstOrThrow();
    const country = await this.catalogue.countryFor(account.country);
    const entity = await this.catalogue.entity(country.entityKey);
    const taxable = n.lines.reduce((s, l) => s + l.amountMinor, 0n);
    const discount = -n.lines
      .filter((l) => l.kind === 'discount')
      .reduce((s, l) => s + l.amountMinor, 0n);
    if (taxable < 0n) throw badRequest('negative_invoice', 'An invoice cannot be negative');
    const tax = await this.tax.compute(
      country.taxRegime,
      entity,
      {
        country: account.country,
        gstin: account.gstin,
        stateCode: account.state_code,
        addressLine1: account.address_line1,
        city: account.city,
        postalCode: account.postal_code,
      },
      taxable,
      account.currency,
      `${n.tenantId}:${n.kind}:${Date.now()}`,
    );
    const taxMinor = tax.lines.reduce((s, t) => s + t.amountMinor, 0n);
    const total = taxable + taxMinor;
    const supplier: PartySnapshot = {
      legalName: entity.legal_name,
      address: entity.address,
      gstin: entity.gstin,
      stateCode: entity.state_code,
      country: entity.country,
      lutArn: country.taxRegime === 'export_lut' ? entity.lut_arn : null,
      taxId: entity.tax_id,
    };
    const customer: PartySnapshot = {
      legalName: account.legal_name,
      address:
        [account.address_line1, account.address_line2, account.city, account.postal_code]
          .filter(Boolean)
          .join(', ') || account.legal_name,
      gstin: account.gstin,
      stateCode: account.state_code,
      country: account.country,
      email: account.billing_email,
    };
    const inv = await trx
      .insertInto('platform.invoice')
      .values({
        tenant_id: n.tenantId,
        subscription_id: n.subscriptionId,
        entity_key: entity.key,
        kind: n.kind,
        status: 'draft',
        currency: account.currency,
        fx_rate_id: n.rate.id,
        fx_rate: n.rate.rate,
        fx_rate_date: n.rate.date,
        fx_source: n.rate.source,
        period_start: n.periodStart,
        period_end: n.periodEnd,
        plan_key: n.planKey,
        cycle: n.cycle,
        students: n.students,
        regime: country.taxRegime,
        place_of_supply: tax.placeOfSupply,
        sac: entity.sac_code,
        supplier: JSON.stringify(supplier),
        customer: JSON.stringify(customer),
        notes: tax.notes,
        subtotal_minor: (taxable + discount).toString(),
        discount_minor: discount.toString(),
        taxable_minor: taxable.toString(),
        tax_minor: taxMinor.toString(),
        total_minor: total.toString(),
        usd_total_minor: convertToUsd(total, n.rate.rate, account.currency).toString(),
        tax_calculation_ref: tax.calculationRef,
        quote_id: n.quoteId ?? null,
        due_at: n.dueAt ?? null,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    if (n.lines.length)
      await trx
        .insertInto('platform.invoice_line')
        .values(
          n.lines.map((l, i) => ({
            invoice_id: inv.id,
            position: i + 1,
            kind: l.kind,
            code: l.code,
            description: l.description,
            quantity: l.quantity,
            unit_minor: l.unitMinor.toString(),
            amount_minor: l.amountMinor.toString(),
            unit_usd_minor: l.unitUsdMinor?.toString() ?? null,
          })),
        )
        .execute();
    if (tax.lines.length)
      await trx
        .insertInto('platform.invoice_tax')
        .values(
          tax.lines.map((t, i) => ({
            invoice_id: inv.id,
            position: i + 1,
            kind: t.kind,
            rate_bp: t.rateBp,
            amount_minor: t.amountMinor.toString(),
            label: t.label,
          })),
        )
        .execute();
    return inv.id;
  }

  /** Next number in the entity's series for the financial year; the row lock keeps it gap-free. */
  async allocateNumber(
    trx: Trx,
    entityKey: string,
    series: 'invoice' | 'credit_note',
    at: Date,
  ): Promise<string> {
    const entity = await trx
      .selectFrom('platform.billing_entity')
      .select(['invoice_prefix', 'credit_note_prefix'])
      .where('key', '=', entityKey)
      .executeTakeFirstOrThrow();
    const fy = financialYear(at);
    const row = await sql<{ last_value: number }>`
      insert into platform.document_sequence (entity_key, series, fy, last_value) values (${entityKey}, ${series}, ${fy}, 1)
      on conflict (entity_key, series, fy) do update set last_value = platform.document_sequence.last_value + 1
      returning last_value`.execute(trx);
    return formatDocumentNumber(
      series === 'invoice' ? entity.invoice_prefix : entity.credit_note_prefix,
      fy,
      row.rows[0]!.last_value,
    );
  }

  /** Gives a draft its number and makes it payable. GST documents must validate first. */
  async issue(trx: Trx, invoiceId: string, at: Date, dueAt?: Date): Promise<string> {
    const inv = await trx
      .selectFrom('platform.invoice')
      .selectAll()
      .where('id', '=', invoiceId)
      .forUpdate()
      .executeTakeFirstOrThrow();
    if (inv.status !== 'draft') return inv.number!;
    const number = await this.allocateNumber(trx, inv.entity_key, 'invoice', at);
    if (inv.regime === 'gst_in' || inv.regime === 'export_lut') {
      const lines = await trx
        .selectFrom('platform.invoice_line')
        .selectAll()
        .where('invoice_id', '=', invoiceId)
        .orderBy('position')
        .execute();
      const taxes = await trx
        .selectFrom('platform.invoice_tax')
        .selectAll()
        .where('invoice_id', '=', invoiceId)
        .orderBy('position')
        .execute();
      const problems = validateGstInvoice(
        toGstDoc({
          number,
          issuedAt: at,
          regime: inv.regime,
          currency: inv.currency,
          supplier: inv.supplier,
          customer: inv.customer,
          placeOfSupply: inv.place_of_supply,
          sac: inv.sac,
          lines: lines.map((l) => ({
            description: l.description,
            quantity: l.quantity,
            unitMinor: big(l.unit_minor),
            amountMinor: big(l.amount_minor),
          })),
          taxableMinor: big(inv.taxable_minor),
          taxLines: taxes.map((t) => ({
            kind: t.kind,
            rateBp: t.rate_bp,
            amountMinor: big(t.amount_minor),
            label: t.label,
          })),
          totalMinor: big(inv.total_minor),
        }),
      );
      if (problems.length)
        throw new AppError(422, 'invoice_invalid', 'The invoice does not meet GST rules', {
          problems,
        });
    }
    await trx
      .updateTable('platform.invoice')
      .set({ number, status: 'open', issued_at: at, due_at: dueAt ?? inv.due_at ?? at })
      .where('id', '=', invoiceId)
      .execute();
    return number;
  }

  /** Re-runs GST validation on an issued invoice (exit criteria, audits). */
  async validate(invoiceId: string): Promise<string[]> {
    const v = await this.view(invoiceId);
    if (v.regime !== 'gst_in' && v.regime !== 'export_lut') return [];
    if (!v.number || !v.issuedAt) return ['number: not issued yet'];
    return validateGstInvoice(
      toGstDoc({
        number: v.number,
        issuedAt: v.issuedAt,
        regime: v.regime as Regime,
        currency: v.currency,
        supplier: v.supplier,
        customer: v.customer,
        placeOfSupply: v.placeOfSupply,
        sac: v.sac,
        lines: v.lines.map((l) => ({
          description: l.description,
          quantity: l.quantity,
          unitMinor: big(l.unitMinor),
          amountMinor: big(l.amountMinor),
        })),
        taxableMinor: big(v.taxableMinor),
        taxLines: v.taxes.map((t) => ({
          kind: t.kind as TaxLine['kind'],
          rateBp: t.rateBp,
          amountMinor: big(t.amountMinor),
          label: t.label,
        })),
        totalMinor: big(v.totalMinor),
      }),
    );
  }

  async view(invoiceId: string, tenantId?: string): Promise<InvoiceView> {
    const inv = await this.db
      .selectFrom('platform.invoice')
      .selectAll()
      .select(sql<string | null>`to_char(fx_rate_date, 'YYYY-MM-DD')`.as('rate_day'))
      .where('id', '=', invoiceId)
      .$if(!!tenantId, (q) => q.where('tenant_id', '=', tenantId!))
      .executeTakeFirst();
    if (!inv) throw notFound('Invoice');
    const [lines, taxes, notes] = await Promise.all([
      this.db
        .selectFrom('platform.invoice_line')
        .selectAll()
        .where('invoice_id', '=', invoiceId)
        .orderBy('position')
        .execute(),
      this.db
        .selectFrom('platform.invoice_tax')
        .selectAll()
        .where('invoice_id', '=', invoiceId)
        .orderBy('position')
        .execute(),
      this.db
        .selectFrom('platform.credit_note')
        .selectAll()
        .where('invoice_id', '=', invoiceId)
        .orderBy('issued_at')
        .execute(),
    ]);
    const due = big(inv.total_minor) - big(inv.amount_paid_minor) - big(inv.amount_credited_minor);
    return {
      id: inv.id,
      tenantId: inv.tenant_id,
      number: inv.number,
      kind: inv.kind,
      status: inv.status,
      currency: inv.currency,
      fxRate: inv.fx_rate,
      fxRateDate: inv.rate_day,
      fxSource: inv.fx_source,
      periodStart: inv.period_start,
      periodEnd: inv.period_end,
      planKey: inv.plan_key,
      cycle: inv.cycle,
      students: inv.students,
      regime: inv.regime,
      placeOfSupply: inv.place_of_supply,
      sac: inv.sac,
      supplier: inv.supplier,
      customer: inv.customer,
      notes: inv.notes,
      lines: lines.map((l) => ({
        kind: l.kind,
        code: l.code,
        description: l.description,
        quantity: l.quantity,
        unitMinor: l.unit_minor,
        amountMinor: l.amount_minor,
        unitUsdMinor: l.unit_usd_minor,
      })),
      taxes: taxes.map((t) => ({
        kind: t.kind,
        rateBp: t.rate_bp,
        amountMinor: t.amount_minor,
        label: t.label,
      })),
      subtotalMinor: inv.subtotal_minor,
      discountMinor: inv.discount_minor,
      taxableMinor: inv.taxable_minor,
      taxMinor: inv.tax_minor,
      totalMinor: inv.total_minor,
      usdTotalMinor: inv.usd_total_minor,
      amountPaidMinor: inv.amount_paid_minor,
      amountCreditedMinor: inv.amount_credited_minor,
      amountDueMinor: (inv.status === 'open' ? (due > 0n ? due : 0n) : 0n).toString(),
      issuedAt: inv.issued_at,
      dueAt: inv.due_at,
      paidAt: inv.paid_at,
      createdAt: inv.created_at,
      creditNotes: notes.map((c) => ({
        id: c.id,
        number: c.number,
        reason: c.reason,
        totalMinor: c.total_minor,
        status: c.status,
        issuedAt: c.issued_at,
      })),
    };
  }

  async list(filter: {
    tenantId?: string;
    status?: string;
    from?: Date;
    to?: Date;
    includeDrafts?: boolean;
    limit?: number;
  }) {
    return this.db
      .selectFrom('platform.invoice as i')
      .leftJoin('platform.tenant_directory as d', 'd.tenant_id', 'i.tenant_id')
      .select([
        'i.id',
        'i.tenant_id',
        'd.name as tenant_name',
        'i.number',
        'i.kind',
        'i.status',
        'i.currency',
        'i.total_minor',
        'i.tax_minor',
        'i.usd_total_minor',
        'i.amount_paid_minor',
        'i.issued_at',
        'i.due_at',
        'i.paid_at',
        'i.created_at',
        'i.period_start',
        'i.period_end',
      ])
      .$if(!!filter.tenantId, (q) => q.where('i.tenant_id', '=', filter.tenantId!))
      .$if(!!filter.status, (q) => q.where('i.status', '=', filter.status as 'open'))
      .$if(!filter.includeDrafts && !filter.status, (q) => q.where('i.status', '<>', 'draft'))
      .$if(!!filter.from, (q) => q.where('i.issued_at', '>=', filter.from!))
      .$if(!!filter.to, (q) => q.where('i.issued_at', '<', filter.to!))
      .orderBy('i.created_at', 'desc')
      .limit(filter.limit ?? 100)
      .execute();
  }

  /**
   * A credit note against an issued invoice: tax is credited in proportion. With
   * `refund`, the caller returns the money through the gateway and records the result.
   */
  async createCreditNote(
    trx: Trx,
    invoiceId: string,
    input: {
      taxableMinor: bigint | null;
      reason: string;
      refund: boolean;
      staffId: string | null;
      at: Date;
    },
  ): Promise<{ id: string; number: string; totalMinor: bigint }> {
    const inv = await trx
      .selectFrom('platform.invoice')
      .selectAll()
      .where('id', '=', invoiceId)
      .forUpdate()
      .executeTakeFirst();
    if (!inv) throw notFound('Invoice');
    if (inv.status === 'draft' || inv.status === 'void')
      throw conflict('not_issued', 'Only issued invoices can be credited');
    const taxable = big(inv.taxable_minor);
    const credited = big(inv.amount_credited_minor);
    const total = big(inv.total_minor);
    const creditTaxable = input.taxableMinor ?? taxable;
    if (creditTaxable <= 0n || creditTaxable > taxable)
      throw badRequest(
        'invalid_amount',
        'The credit must be more than zero and at most the taxable value',
      );
    const taxes = await trx
      .selectFrom('platform.invoice_tax')
      .selectAll()
      .where('invoice_id', '=', invoiceId)
      .orderBy('position')
      .execute();
    const taxLines = taxes.map((t) => ({
      kind: t.kind,
      rateBp: t.rate_bp,
      label: t.label,
      amountMinor: (taxable === 0n
        ? 0n
        : mulDivRound(big(t.amount_minor), creditTaxable, taxable)
      ).toString(),
    }));
    const creditTax = taxLines.reduce((s, t) => s + BigInt(t.amountMinor), 0n);
    const creditTotal = creditTaxable + creditTax;
    if (credited + creditTotal > total)
      throw conflict('over_credit', 'This would credit more than the invoice total');
    if (input.refund && big(inv.amount_paid_minor) < creditTotal)
      throw conflict('not_paid', 'You can refund only what was paid');
    const number = await this.allocateNumber(trx, inv.entity_key, 'credit_note', input.at);
    const cn = await trx
      .insertInto('platform.credit_note')
      .values({
        invoice_id: invoiceId,
        tenant_id: inv.tenant_id,
        number,
        reason: input.reason,
        taxable_minor: creditTaxable.toString(),
        tax_minor: creditTax.toString(),
        total_minor: creditTotal.toString(),
        tax_lines: JSON.stringify(taxLines),
        refund: input.refund,
        status: 'issued',
        issued_by: input.staffId,
        issued_at: input.at,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    const newCredited = credited + creditTotal;
    const settled = big(inv.amount_paid_minor) + newCredited >= total;
    await trx
      .updateTable('platform.invoice')
      .set({
        amount_credited_minor: newCredited.toString(),
        // An unpaid invoice credited in full is cancelled (void); it needs no payment.
        ...(inv.status === 'open' && settled && !input.refund
          ? { status: 'void' as const, voided_at: input.at }
          : {}),
      })
      .where('id', '=', invoiceId)
      .execute();
    return { id: cn.id, number, totalMinor: creditTotal };
  }
}

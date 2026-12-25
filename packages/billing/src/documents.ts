import {
  EXPORT_PLACE_OF_SUPPLY,
  GST_SAAS_RATE_BP,
  gstLines,
  isGstStateCode,
  isValidGstin,
  normaliseGstin,
  type TaxLine,
} from './gst';

/**
 * Invoice and credit-note numbers (CGST Rule 46(b)): consecutive, unique per
 * financial year, at most 16 characters of letters, digits, '-' and '/'.
 */

export const DOCUMENT_NUMBER = /^[A-Za-z0-9/-]{1,16}$/;
export const PREFIX = /^[A-Z0-9]{1,4}$/;

/** Indian financial year (April–March) in IST: 2026-04-01 → "2627". */
export function financialYear(at: Date): string {
  const ist = new Date(at.getTime() + 330 * 60_000);
  const y = ist.getUTCFullYear();
  const start = ist.getUTCMonth() >= 3 ? y : y - 1;
  return `${String(start % 100).padStart(2, '0')}${String((start + 1) % 100).padStart(2, '0')}`;
}

export function formatDocumentNumber(prefix: string, fy: string, seq: number): string {
  if (!PREFIX.test(prefix)) throw new RangeError('Prefix must be 1–4 letters or digits');
  if (!Number.isInteger(seq) || seq < 1 || seq > 999_999)
    throw new RangeError('Sequence out of range');
  return `${prefix}/${fy}/${String(seq).padStart(6, '0')}`;
}

export type TaxRegime = 'gst_in' | 'us_sales_tax' | 'export_lut' | 'none';
export const TAX_REGIMES: readonly TaxRegime[] = ['gst_in', 'us_sales_tax', 'export_lut', 'none'];

export interface Party {
  legalName: string;
  address: string;
  gstin?: string | null;
  stateCode?: string | null;
  country: string;
}

export interface DocumentLine {
  description: string;
  quantity: number;
  unitMinor: bigint;
  amountMinor: bigint;
}

/** What a GST tax invoice must carry, as stored on the invoice. */
export interface GstDocument {
  number: string;
  issuedAt: Date;
  regime: TaxRegime;
  currency: string;
  supplier: Party;
  customer: Party;
  placeOfSupply: string;
  sac: string;
  lines: readonly DocumentLine[];
  taxableMinor: bigint;
  taxLines: readonly TaxLine[];
  totalMinor: bigint;
  lutArn?: string | null;
}

/**
 * Checks an Indian-entity invoice against GST rules. Returns every problem found;
 * an empty list means it may be issued. Used at issue time and by the exit criteria.
 */
export function validateGstInvoice(d: GstDocument): string[] {
  const problems: string[] = [];
  if (!DOCUMENT_NUMBER.test(d.number))
    problems.push('number: 1–16 characters of letters, digits, "-" or "/"');
  if (!d.supplier.legalName.trim() || !d.supplier.address.trim())
    problems.push('supplier: name and address required');
  if (!d.supplier.gstin || !isValidGstin(d.supplier.gstin))
    problems.push('supplier: valid GSTIN required');
  const supplierState = d.supplier.gstin ? normaliseGstin(d.supplier.gstin).slice(0, 2) : '';
  if (d.supplier.stateCode && d.supplier.stateCode !== supplierState)
    problems.push('supplier: state does not match GSTIN');
  if (!d.customer.legalName.trim() || !d.customer.address.trim())
    problems.push('customer: name and address required');
  if (d.customer.gstin) {
    if (!isValidGstin(d.customer.gstin)) problems.push('customer: GSTIN is not valid');
    else if (normaliseGstin(d.customer.gstin).slice(0, 2) !== d.placeOfSupply)
      problems.push('place of supply: must be the state of the customer GSTIN');
  }
  if (!/^99\d{4}$/.test(d.sac)) problems.push('sac: a 6-digit services code (99xxxx) is required');

  const lineSum = d.lines.reduce((s, l) => s + l.amountMinor, 0n);
  if (lineSum !== d.taxableMinor)
    problems.push('taxable value: must equal the sum of lines after discount');
  for (const l of d.lines)
    if (l.amountMinor !== l.unitMinor * BigInt(l.quantity))
      problems.push(`line "${l.description}": amount must be quantity × unit`);
  const taxSum = d.taxLines.reduce((s, t) => s + t.amountMinor, 0n);
  if (d.totalMinor !== d.taxableMinor + taxSum)
    problems.push('total: must equal taxable value plus tax');

  if (d.regime === 'gst_in') {
    if (d.currency !== 'INR') problems.push('currency: domestic GST invoices are in INR');
    if (!isGstStateCode(d.placeOfSupply))
      problems.push('place of supply: a valid state code is required');
    else if (supplierState) {
      const expected = gstLines(d.taxableMinor, supplierState, d.placeOfSupply, GST_SAAS_RATE_BP);
      const same =
        expected.length === d.taxLines.length &&
        expected.every(
          (e, i) =>
            d.taxLines[i]!.kind === e.kind &&
            d.taxLines[i]!.rateBp === e.rateBp &&
            d.taxLines[i]!.amountMinor === e.amountMinor,
        );
      if (!same)
        problems.push(
          supplierState === d.placeOfSupply
            ? 'tax: intra-state supply needs CGST 9% + SGST/UTGST 9%'
            : 'tax: inter-state supply needs IGST 18%',
        );
    }
  } else if (d.regime === 'export_lut') {
    if (d.placeOfSupply !== EXPORT_PLACE_OF_SUPPLY)
      problems.push('place of supply: exports use 96 (other country)');
    if (d.taxLines.length) problems.push('tax: exports under LUT carry no IGST');
    if (!d.lutArn?.trim()) problems.push('lut: the LUT ARN must be shown');
    if (d.customer.country === 'IN') problems.push('customer: an export customer is outside India');
  } else {
    problems.push('regime: only gst_in and export_lut invoices are GST documents');
  }
  return problems;
}

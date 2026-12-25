import { percentOf } from './math';

/**
 * Indian GST rules for our own SaaS invoices (ADR 0005 §6). SaaS is taxed at 18%.
 * Place of supply for services to a registered person is their GSTIN's state;
 * for an unregistered person, their billing address state.
 */

/** GST state and union territory codes in current use (25 and 28 were merged away). */
export const GST_STATES: Readonly<Record<string, string>> = {
  '01': 'Jammu and Kashmir',
  '02': 'Himachal Pradesh',
  '03': 'Punjab',
  '04': 'Chandigarh',
  '05': 'Uttarakhand',
  '06': 'Haryana',
  '07': 'Delhi',
  '08': 'Rajasthan',
  '09': 'Uttar Pradesh',
  '10': 'Bihar',
  '11': 'Sikkim',
  '12': 'Arunachal Pradesh',
  '13': 'Nagaland',
  '14': 'Manipur',
  '15': 'Mizoram',
  '16': 'Tripura',
  '17': 'Meghalaya',
  '18': 'Assam',
  '19': 'West Bengal',
  '20': 'Jharkhand',
  '21': 'Odisha',
  '22': 'Chhattisgarh',
  '23': 'Madhya Pradesh',
  '24': 'Gujarat',
  '26': 'Dadra and Nagar Haveli and Daman and Diu',
  '27': 'Maharashtra',
  '29': 'Karnataka',
  '30': 'Goa',
  '31': 'Lakshadweep',
  '32': 'Kerala',
  '33': 'Tamil Nadu',
  '34': 'Puducherry',
  '35': 'Andaman and Nicobar Islands',
  '36': 'Telangana',
  '37': 'Andhra Pradesh',
  '38': 'Ladakh',
  '97': 'Other Territory',
};

/** Place-of-supply code used for exports. */
export const EXPORT_PLACE_OF_SUPPLY = '96';

/** Union territories without a legislature charge UTGST in place of SGST. */
const UTGST_TERRITORIES = new Set(['04', '26', '31', '35', '38']);

export const GST_SAAS_RATE_BP = 1800;

const GSTIN_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const GSTIN_SHAPE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

/** The GSTIN check character (mod-36 algorithm published by GSTN). */
export function gstinCheckChar(first14: string): string {
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const v = GSTIN_CHARS.indexOf(first14[i]!);
    if (v < 0) throw new RangeError('Invalid GSTIN character');
    const product = v * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(product / 36) + (product % 36);
  }
  return GSTIN_CHARS[(36 - (sum % 36)) % 36]!;
}

export function normaliseGstin(value: string): string {
  return value.replace(/\s+/g, '').toUpperCase();
}

export function isValidGstin(value: string): boolean {
  const g = normaliseGstin(value);
  return (
    GSTIN_SHAPE.test(g) && g.slice(0, 2) in GST_STATES && gstinCheckChar(g.slice(0, 14)) === g[14]
  );
}

export function isGstStateCode(code: string): boolean {
  return code in GST_STATES;
}

/** Place of supply: the GSTIN's state when the customer has one, else their address state. */
export function placeOfSupply(customer: {
  gstin?: string | null;
  stateCode?: string | null;
}): string | null {
  if (customer.gstin && isValidGstin(customer.gstin))
    return normaliseGstin(customer.gstin).slice(0, 2);
  if (customer.stateCode && isGstStateCode(customer.stateCode)) return customer.stateCode;
  return null;
}

export type TaxKind = 'CGST' | 'SGST' | 'UTGST' | 'IGST' | 'SALES_TAX';

export interface TaxLine {
  kind: TaxKind;
  /** Basis points; 0 for a calculated sales tax whose rate is per jurisdiction. */
  rateBp: number;
  amountMinor: bigint;
  label: string;
}

/** 18% GST on `taxable`: CGST + SGST/UTGST inside the supplier's state, IGST across states. */
export function gstLines(
  taxableMinor: bigint,
  supplierState: string,
  pos: string,
  rateBp = GST_SAAS_RATE_BP,
): TaxLine[] {
  if (supplierState === pos) {
    const half = rateBp / 2;
    const second: TaxKind = UTGST_TERRITORIES.has(pos) ? 'UTGST' : 'SGST';
    return [
      {
        kind: 'CGST',
        rateBp: half,
        amountMinor: percentOf(taxableMinor, half),
        label: `CGST ${half / 100}%`,
      },
      {
        kind: second,
        rateBp: half,
        amountMinor: percentOf(taxableMinor, half),
        label: `${second} ${half / 100}%`,
      },
    ];
  }
  return [
    {
      kind: 'IGST',
      rateBp,
      amountMinor: percentOf(taxableMinor, rateBp),
      label: `IGST ${rateBp / 100}%`,
    },
  ];
}

export const LUT_NOTE = 'Supply meant for export under LUT without payment of IGST';

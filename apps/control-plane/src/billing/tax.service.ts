import { Inject, Injectable } from '@nestjs/common';
import {
  EXPORT_PLACE_OF_SUPPLY,
  GST_STATES,
  gstLines,
  LUT_NOTE,
  normaliseGstin,
  placeOfSupply,
  type TaxLine,
} from '@edusaas/billing';
import { AppError, badRequest } from '@edusaas/http';
import { GATEWAYS, type GatewayRegistry } from './infra';

export type Regime = 'gst_in' | 'us_sales_tax' | 'export_lut' | 'none';

export interface TaxAccount {
  country: string;
  gstin: string | null;
  stateCode: string | null;
  addressLine1: string | null;
  city: string | null;
  postalCode: string | null;
}

export interface TaxEntity {
  state_code: string | null;
  gstin: string | null;
  lut_arn: string | null;
}

export interface TaxResult {
  placeOfSupply: string | null;
  lines: TaxLine[];
  calculationRef: string | null;
  notes: string[];
}

/** Tax for one document under the country's regime (ADR 0005 §6). */
@Injectable()
export class TaxService {
  constructor(@Inject(GATEWAYS) private readonly gateways: GatewayRegistry) {}

  async compute(
    regime: Regime,
    entity: TaxEntity,
    account: TaxAccount,
    taxableMinor: bigint,
    currency: string,
    reference: string,
  ): Promise<TaxResult> {
    switch (regime) {
      case 'gst_in': {
        const pos = placeOfSupply({ gstin: account.gstin, stateCode: account.stateCode });
        if (!pos)
          throw badRequest(
            'billing_details_required',
            'Add your state, or your GSTIN, to your billing details first',
          );
        const supplierState = entity.gstin
          ? normaliseGstin(entity.gstin).slice(0, 2)
          : entity.state_code;
        if (!supplierState)
          throw new AppError(500, 'entity_incomplete', 'The billing entity has no GSTIN');
        return {
          placeOfSupply: pos,
          lines: gstLines(taxableMinor, supplierState, pos),
          calculationRef: null,
          notes: [`Place of supply: ${GST_STATES[pos]} (${pos})`],
        };
      }
      case 'export_lut':
        return {
          placeOfSupply: EXPORT_PLACE_OF_SUPPLY,
          lines: [],
          calculationRef: null,
          notes: [LUT_NOTE, `LUT ARN: ${entity.lut_arn ?? ''}`],
        };
      case 'us_sales_tax': {
        const calc = this.gateways.tax;
        if (!calc)
          return {
            placeOfSupply: null,
            lines: [],
            calculationRef: null,
            notes: ['Sales tax not calculated: Stripe Tax is not configured.'],
          };
        if (!account.postalCode)
          throw badRequest(
            'billing_details_required',
            'Add your billing address (with ZIP code) first',
          );
        const q = await calc.calculate({
          currency,
          amountMinor: taxableMinor,
          reference,
          address: {
            line1: account.addressLine1,
            city: account.city,
            state: account.stateCode,
            postalCode: account.postalCode,
            country: account.country,
          },
        });
        const sum = q.lines.reduce((s, l) => s + l.amountMinor, 0n);
        const lines =
          sum === q.taxMinor
            ? q.lines.map((l) => ({
                kind: 'SALES_TAX' as const,
                rateBp: l.rateBp,
                amountMinor: l.amountMinor,
                label: l.label,
              }))
            : q.taxMinor > 0n
              ? [
                  {
                    kind: 'SALES_TAX' as const,
                    rateBp: 0,
                    amountMinor: q.taxMinor,
                    label: 'Sales tax',
                  },
                ]
              : [];
        return {
          placeOfSupply: account.stateCode,
          lines,
          calculationRef: q.calculationRef,
          notes: [],
        };
      }
      default:
        return { placeOfSupply: null, lines: [], calculationRef: null, notes: [] };
    }
  }
}

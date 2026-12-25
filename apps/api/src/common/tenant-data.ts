import { sql } from 'kysely';
import { z } from '@edusaas/config';
import { resolveTerminology, type Terminology } from '@edusaas/domain';
import type { TenantInfo } from './request-context';
import type { TenantTrx } from '../tenancy/tenant-db.service';

/** The tenant's merged terminology (org type defaults + its overrides). */
export const termsFor = (t: TenantInfo): Terminology =>
  resolveTerminology(t.orgType, t.terminology);

/** Next value of a per-tenant counter (enquiry numbers, admission numbers, certificate serials). */
export async function nextCounter(trx: TenantTrx, key: string): Promise<number> {
  const { rows } = await sql<{ value: string }>`
    insert into app.counter (tenant_id, key, value) values (app.current_tenant_id(), ${key}, 1)
    on conflict (tenant_id, key) do update set value = app.counter.value + 1
    returning value`.execute(trx);
  return Number(rows[0]!.value);
}

export const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
  .refine(
    (s) =>
      !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) &&
      new Date(`${s}T00:00:00Z`).toISOString().startsWith(s),
    'Not a real date',
  );
export const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/, 'Use HH:MM');
export const text = (max: number) => z.string().trim().min(1).max(max);
export const optText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((v) => (v ? v : null));
export const gender = z.enum(['female', 'male', 'other', 'undisclosed']);
export const relationship = z.enum([
  'mother',
  'father',
  'guardian',
  'grandparent',
  'sibling',
  'other',
]);
export const email = z.string().trim().email().max(254);
export const phone = z
  .string()
  .trim()
  .regex(/^\+?[0-9][0-9 ()-]{5,18}[0-9]$/, 'Not a phone number');
export const weekdays = z
  .array(z.number().int().min(1).max(7))
  .min(1)
  .max(7)
  .transform((d) => [...new Set(d)].sort());

/** Today's date in the tenant's timezone. */
export function todayIn(timezone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

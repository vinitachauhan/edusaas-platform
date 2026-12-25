import type { Response } from 'express';
import { z } from '@edusaas/config';
import { csvLine, writeXlsx } from '@edusaas/data-jobs';
import type { Target } from '@edusaas/permissions';
import { NO_STUDENT } from '../attendance/attendance.service';
import { requireSession, requireTenant, type RequestContext } from '../common/request-context';
import type { GroupTree } from '../org/group-tree';

/** Amounts are integers in minor units (paise, cents), never floats. */
export const minor = z.number().int().positive().max(1_000_000_000_00);
export const minorOrZero = z.number().int().min(0).max(1_000_000_000_00);
/** Client-chosen, so a retried request records nothing twice. */
export const idemKey = z
  .string()
  .trim()
  .min(8)
  .max(100)
  .regex(/^[\w:.-]+$/);

/** A staff target for a class: self and linked_children grants never match it. */
export const groupTarget = (tree: GroupTree, groupId: string): Target => ({
  ...tree.target(groupId),
  studentId: NO_STUDENT,
});

/** A branch-wide staff target (structures without a class, expenses, payouts). */
export const branchTarget = (branchId: string | null): Target => ({
  branchId,
  studentId: NO_STUDENT,
});

/** The tenant facts most fee operations need. */
export function tenantOf(ctx: RequestContext) {
  const t = requireTenant(ctx);
  return {
    tenantId: t.tenantId,
    name: t.name,
    currency: t.currency,
    timezone: t.timezone,
    country: t.country,
    userId: requireSession(ctx).userId,
  };
}

export const tableFormat = z.enum(['json', 'csv', 'xlsx']).default('json');

/** Sends rows as CSV or xlsx (first row is the header). */
export function sendTable(
  res: Response,
  name: string,
  format: 'csv' | 'xlsx',
  rows: readonly (readonly unknown[])[],
) {
  res.setHeader(
    'content-disposition',
    `attachment; filename="${name.replace(/[^\w.-]/g, '_')}.${format}"`,
  );
  res.setHeader('cache-control', 'private, no-store');
  res.setHeader('x-content-type-options', 'nosniff');
  if (format === 'xlsx') {
    res.setHeader(
      'content-type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    res.send(
      Buffer.from(
        writeXlsx(rows.map((r) => r.map((c) => (c === null || c === undefined ? '' : String(c))))),
      ),
    );
  } else {
    res.setHeader('content-type', 'text/csv; charset=utf-8');
    res.send(`\ufeff${rows.map((r) => csvLine(r)).join('')}`);
  }
}

/** Minor units as a plain decimal string for exports ("1234.50"). */
export function major(minorUnits: number, digits: number) {
  return (minorUnits / 10 ** digits).toFixed(digits);
}

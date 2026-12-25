import { sql } from 'kysely';
import { AppError } from '../common/errors';
import type { TenantInfo } from '../common/request-context';
import type { TenantTrx } from '../tenancy/tenant-db.service';

/** Roles that do not count as staff for plan limits (draft: billed per student). */
export const NON_STAFF_TEMPLATES = ['student', 'parent'] as const;

export interface TenantUsage {
  activeStudents: number;
  staff: number;
  branches: number;
}

/** Counts inside one tenant's RLS transaction. */
export async function countUsage(trx: TenantTrx): Promise<TenantUsage> {
  const r = (
    await sql<{ students: string; staff: string; branches: string }>`
      select (select count(*) from app.student) students,
             (select count(distinct m.id)
                from app.membership m
                join app.role_assignment ra on ra.membership_id = m.id
                join app.role r on r.id = ra.role_id
               where m.status = 'active'
                 and (r.template_key is null or r.template_key not in ('student', 'parent'))) staff,
             (select count(*) from app.branch) branches`.execute(trx)
  ).rows[0]!;
  return {
    activeStudents: Number(r.students),
    staff: Number(r.staff),
    branches: Number(r.branches),
  };
}

/**
 * Refuses an action that would take the tenant past a plan limit (staff, branches).
 * Students are never refused: going over the student cap prompts an upgrade instead
 * (ADR 0005 §7), so no school is stopped from admitting a child.
 */
export async function assertWithinLimit(
  trx: TenantTrx,
  tenant: TenantInfo,
  key: 'staff' | 'branches',
  adding = 1,
): Promise<void> {
  const limit = tenant.limits?.[key];
  if (limit === null || limit === undefined) return;
  const usage = await countUsage(trx);
  if (usage[key] + adding > limit)
    throw new AppError(
      403,
      'plan_limit',
      key === 'staff'
        ? `Your plan allows ${limit} staff members. Upgrade to add more.`
        : `Your plan allows ${limit} branches. Upgrade to add more.`,
      { limit: key, max: limit, current: usage[key] },
    );
}

/**
 * Bytes stored: documents, uploaded recordings, Phase 9 files, live-class media (raw
 * files not yet deleted and encoded tracks) and board strokes (the plan's storage_gb;
 * ADR 0008 §8, ADR 0011 §9, ADR 0012 §8).
 */
export async function storageUsedBytes(trx: TenantTrx): Promise<number> {
  const r = (
    await sql<{ used: string }>`
      select coalesce((select sum(size_bytes) from app.document), 0)
           + coalesce((select sum(size_bytes) from app.recording), 0)
           + coalesce((select sum(size_bytes) from app.stored_file), 0)
           + coalesce((select sum(raw_bytes) from app.media_track
                       where raw_deleted_at is null and status <> 'deleted'), 0)
           + coalesce((select sum(encoded_bytes) from app.media_track where status <> 'deleted'), 0)
           + coalesce((select sum(bytes) from app.board_event), 0) used`.execute(trx)
  ).rows[0]!;
  return Number(r.used);
}

/** Refuses a file that would take the tenant past its storage_gb limit. */
export async function assertStorageFor(
  trx: TenantTrx,
  tenant: TenantInfo,
  adding: number,
): Promise<void> {
  const gb = tenant.limits?.storage_gb;
  if (gb === null || gb === undefined) return;
  const max = gb * 1024 ** 3;
  const used = await storageUsedBytes(trx);
  if (used + adding > max)
    throw new AppError(
      403,
      'plan_limit',
      `Your plan includes ${gb} GB of storage. Delete files or upgrade to add more.`,
      { limit: 'storage_gb', max: gb, currentBytes: used },
    );
}

import { createHash, randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { Grant } from '@edusaas/permissions';
import type { DeviceInfo, MemberInfo, SessionInfo, TenantInfo } from '../common/request-context';
import { TenantPools } from '../tenancy/tenant-pools.service';

/** `edd_<8 lowercase letters or digits>_<43 base64url characters>`. */
const KEY_PATTERN = /^edd_([a-z0-9]{8})_([A-Za-z0-9_-]{43})$/;
/** last_seen_at is written at most this often per device, so a busy reader does not write on every batch. */
const SEEN_EVERY_MS = 60_000;

export const hashDeviceKey = (key: string) => createHash('sha256').update(key).digest();

/** A new key: shown once to the admin, kept only as a hash (ADR 0014 section 1). */
export function newDeviceKey(): { key: string; prefix: string; hash: Buffer } {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const prefix = Array.from(randomBytes(8), (b) => alphabet[b % alphabet.length]).join('');
  const key = `edd_${prefix}_${randomBytes(32).toString('base64url')}`;
  return { key, prefix, hash: hashDeviceKey(key) };
}

/**
 * What a device may do, as grants. A device acts through the same routes and checks
 * as a person holding exactly these grants (ADR 0014 section 1).
 */
export function deviceGrants(device: DeviceInfo): Grant[] {
  const source = { kind: 'role' as const, roleId: 'device', assignmentId: device.id };
  if (device.kind === 'gps')
    return [{ permission: 'transport.track', scope: { type: 'self' }, source }];
  const branch = { type: 'branch' as const, branchId: device.branchId };
  return [
    { permission: 'attendance.mark', scope: branch, source },
    { permission: 'hr.staff_attendance.mark', scope: branch, source },
  ];
}

@Injectable()
export class DeviceAuthService {
  private readonly seen = new Map<string, number>();

  constructor(@Inject(TenantPools) private readonly pools: TenantPools) {}

  /** The device holding this key in this tenant, or null (unknown, malformed or revoked). */
  async authenticate(
    tenant: TenantInfo,
    key: string,
  ): Promise<{ session: SessionInfo; member: MemberInfo } | null> {
    if (!KEY_PATTERN.test(key)) return null;
    const hash = hashDeviceKey(key);
    const row = await this.pools.withTenant(
      { tenantId: tenant.tenantId, actorType: 'system' },
      async (trx) => {
        const d = await trx
          .selectFrom('app.device')
          .select(['id', 'name', 'kind', 'branch_id', 'vehicle_id', 'revoked_at'])
          .where('key_hash', '=', hash)
          .executeTakeFirst();
        if (!d || d.revoked_at) return null;
        const last = this.seen.get(d.id) ?? 0;
        if (Date.now() - last > SEEN_EVERY_MS) {
          this.seen.set(d.id, Date.now());
          await trx
            .updateTable('app.device')
            .set({ last_seen_at: new Date() })
            .where('id', '=', d.id)
            .execute();
        }
        return d;
      },
    );
    if (!row) return null;
    const device: DeviceInfo = {
      id: row.id,
      name: row.name,
      kind: row.kind,
      branchId: row.branch_id,
      vehicleId: row.vehicle_id,
    };
    return {
      session: {
        sessionId: `device:${device.id}`,
        userId: device.id,
        personId: device.id,
        amr: ['device'],
        // A device has no person to challenge; its key is its factor.
        mfaSatisfied: true,
        isHomeRegion: true,
        viaCookie: false,
        device,
      },
      member: {
        membershipId: device.id,
        grants: deviceGrants(device),
        subject: {
          userId: device.id,
          studentIds: [],
          enrolledGroupIds: [],
          childStudentIds: [],
          childGroupIds: [],
        },
        requiresMfa: false,
      },
    };
  }

  /** Forget the last-seen throttle for a device (after revoking or rotating its key). */
  forget(deviceId: string) {
    this.seen.delete(deviceId);
  }
}

import { createHash, randomBytes } from 'node:crypto';
import { BlockList, isIP } from 'node:net';
import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { API_KEY_EXCLUDED, effectiveGrants, type Scope } from '@edusaas/permissions';
import type { MemberInfo, SessionInfo, TenantInfo } from '../common/request-context';
import { TenantPools } from '../tenancy/tenant-pools.service';

/** `eak_<8 lowercase letters or digits>_<43 base64url characters>`. */
export const API_KEY_PATTERN = /^eak_([a-z0-9]{8})_([A-Za-z0-9_-]{43})$/;
/** last_used_at is written at most this often per key. */
const USED_EVERY_MS = 60_000;

export const hashApiKey = (key: string) => createHash('sha256').update(key).digest();

/** A new key: shown once to the admin, kept only as a hash (ADR 0015 section 1). */
export function newApiKey(): { key: string; prefix: string; hash: Buffer } {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const prefix = Array.from(randomBytes(8), (b) => alphabet[b % alphabet.length]).join('');
  const key = `eak_${prefix}_${randomBytes(32).toString('base64url')}`;
  return { key, prefix, hash: hashApiKey(key) };
}

/** Whether an address is inside any of the CIDR blocks (an empty list allows every address). */
export function ipAllowed(ip: string | null, cidrs: readonly string[]): boolean {
  if (!cidrs.length) return true;
  if (!ip) return false;
  // Express reports IPv4 clients of a dual-stack socket as ::ffff:a.b.c.d.
  const addr = ip.startsWith('::ffff:') && isIP(ip.slice(7)) === 4 ? ip.slice(7) : ip;
  const family = isIP(addr);
  if (!family) return false;
  const list = new BlockList();
  for (const c of cidrs) {
    const [net, bits] = c.split('/');
    const f = isIP(net!);
    if (!f) continue;
    list.addSubnet(net!, Number(bits ?? (f === 4 ? 32 : 128)), f === 4 ? 'ipv4' : 'ipv6');
  }
  return list.check(addr, family === 4 ? 'ipv4' : 'ipv6');
}

export type ApiKeyRefusal = 'unknown' | 'expired' | 'ip_not_allowed';

/**
 * Authenticates `Bearer eak_…` keys. A key acts as a member holding exactly its
 * role's permissions at its scope, minus the ones no key may hold, so every route
 * checks it with the same code as a person.
 */
@Injectable()
export class ApiKeyAuthService {
  private readonly used = new Map<string, number>();

  constructor(@Inject(TenantPools) private readonly pools: TenantPools) {}

  async authenticate(
    tenant: TenantInfo,
    key: string,
    ip: string | null,
  ): Promise<{ session: SessionInfo; member: MemberInfo } | { refused: ApiKeyRefusal }> {
    if (!API_KEY_PATTERN.test(key)) return { refused: 'unknown' };
    const hash = hashApiKey(key);
    const found = await this.pools.withTenant(
      { tenantId: tenant.tenantId, actorType: 'system' },
      async (trx) => {
        const k = await trx
          .selectFrom('app.api_key as k')
          .innerJoin('app.role as r', 'r.id', 'k.role_id')
          .leftJoin('app.role_permission as rp', 'rp.role_id', 'r.id')
          .select([
            'k.id',
            'k.name',
            'k.role_id',
            'k.scope_type',
            'k.branch_id',
            'k.expires_at',
            'k.revoked_at',
            sql<string[]>`k.ip_allowlist::text[]`.as('ip_allowlist'),
            'r.enabled',
            sql<
              string[]
            >`coalesce(array_agg(rp.permission_key) filter (where rp.permission_key is not null), '{}')`.as(
              'permissions',
            ),
          ])
          .where('k.key_hash', '=', hash)
          .groupBy(['k.id', 'r.enabled'])
          .executeTakeFirst();
        if (!k || k.revoked_at || !k.enabled) return { refused: 'unknown' as const };
        if (k.expires_at && new Date(k.expires_at).getTime() <= Date.now())
          return { refused: 'expired' as const };
        if (!ipAllowed(ip, k.ip_allowlist)) return { refused: 'ip_not_allowed' as const };
        const last = this.used.get(k.id) ?? 0;
        if (Date.now() - last > USED_EVERY_MS) {
          this.used.set(k.id, Date.now());
          await trx
            .updateTable('app.api_key')
            .set({ last_used_at: new Date(), last_used_ip: ip })
            .where('id', '=', k.id)
            .execute();
        }
        return { key: k };
      },
    );
    if (found.refused) return { refused: found.refused };
    const k = found.key!;
    const scope: Scope =
      k.scope_type === 'branch' ? { type: 'branch', branchId: k.branch_id! } : { type: 'tenant' };
    const grants = effectiveGrants([
      {
        assignmentId: k.id,
        roleId: k.role_id,
        permissions: k.permissions.filter((p) => !API_KEY_EXCLUDED.has(p)),
        scope,
      },
    ]);
    return {
      session: {
        sessionId: `api_key:${k.id}`,
        userId: k.id,
        personId: k.id,
        amr: ['api_key'],
        // A key has no person to challenge; the key is its factor.
        mfaSatisfied: true,
        isHomeRegion: true,
        viaCookie: false,
        apiKey: { id: k.id, name: k.name },
      },
      member: {
        membershipId: k.id,
        grants,
        subject: {
          userId: k.id,
          studentIds: [],
          enrolledGroupIds: [],
          childStudentIds: [],
          childGroupIds: [],
        },
        requiresMfa: false,
      },
    };
  }

  /** Forget the last-used throttle for a key (after revoking or rotating it). */
  forget(keyId: string) {
    this.used.delete(keyId);
  }
}

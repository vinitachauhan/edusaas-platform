import { Inject, Injectable } from '@nestjs/common';
import { generateToken, hashToken, type ImpersonationVerifier } from '@edusaas/identity';
import { AuditService } from '../audit/audit.service';
import { forbidden, unauthorized } from '../common/errors';
import { AUTH_DB, type RegionDb } from '../infra/database';
import { TenantDb } from '../tenancy/tenant-db.service';
import { recordSecurityEvent } from './security-events';

export const IMPERSONATION_VERIFIER = Symbol('IMPERSONATION_VERIFIER');

/** The control plane allows 60 minutes at most; a little slack for clock skew. */
const MAX_REMAINING_MS = 61 * 60_000;

/**
 * Impersonation in the region (ADR 0004): an approved, time-boxed "log in as"
 * started from the Admin console. The session works for one tenant only, ends
 * hard at `endsAt`, and the tenant's audit log shows when it started and ended.
 */
@Injectable()
export class ImpersonationService {
  constructor(
    @Inject(AUTH_DB) private readonly authDb: RegionDb,
    @Inject(IMPERSONATION_VERIFIER) private readonly verifier: ImpersonationVerifier,
    private readonly tenantDb: TenantDb,
    private readonly audit: AuditService,
  ) {}

  async start(assertion: string, meta: { ip: string | null; userAgent: string | null }) {
    let c;
    try {
      c = await this.verifier.verify(assertion);
    } catch {
      throw unauthorized('The impersonation link has expired. Start it again from the console.');
    }
    const remaining = c.endsAt.getTime() - Date.now();
    if (remaining <= 0 || remaining > MAX_REMAINING_MS)
      throw unauthorized('This impersonation is outside its time limit');
    const fresh = await this.authDb
      .insertInto('identity.used_assertion')
      .values({ jti: c.jti, expires_at: new Date(Date.now() + 5 * 60_000) })
      .onConflict((oc) => oc.column('jti').doNothing())
      .executeTakeFirst();
    if (Number(fresh.numInsertedOrUpdatedRows ?? 0) === 0)
      throw unauthorized('This impersonation link was already used');

    const user = await this.authDb
      .selectFrom('identity.user_account')
      .select(['id', 'display_name', 'status'])
      .where('person_id', '=', c.personId)
      .executeTakeFirst();
    if (!user || user.status !== 'active')
      throw forbidden('That user has no active account in this region');

    const membershipId = await this.tenantDb.runAsPlatform(c.tenantId, async (trx) => {
      const tenant = await trx
        .selectFrom('app.tenant')
        .select('subscription_state')
        .executeTakeFirst();
      if (!tenant || tenant.subscription_state === 'deleted')
        throw forbidden('Organisation not found');
      const m = await trx
        .selectFrom('app.membership')
        .select('id')
        .where('user_id', '=', user.id)
        .where('status', '=', 'active')
        .executeTakeFirst();
      if (!m) throw forbidden('That user is not an active member of this organisation');
      await this.audit.record(
        trx,
        { ip: meta.ip, userAgent: meta.userAgent },
        'impersonation.started',
        { type: 'membership', id: m.id },
        {
          impersonationId: c.impersonationId,
          staffId: c.staffId,
          staffName: c.staffName,
          ticketRef: c.ticketRef,
          reason: c.reason,
          endsAt: c.endsAt.toISOString(),
          user: user.display_name,
        },
      );
      return m.id;
    });

    const token = generateToken();
    await this.authDb
      .insertInto('identity.session')
      .values({
        user_id: user.id,
        token_hash: hashToken(token),
        amr: ['impersonation'],
        // The staff member passed the console's mandatory MFA.
        mfa_verified_at: new Date(),
        user_agent: meta.userAgent?.slice(0, 500) ?? null,
        ip: meta.ip,
        expires_at: c.endsAt,
        impersonation_id: c.impersonationId,
        impersonator_staff_id: c.staffId,
        impersonator_name: c.staffName,
        impersonation_ticket: c.ticketRef,
        restricted_tenant_id: c.tenantId,
      })
      .execute();
    // The person sees it in their own security history too.
    await recordSecurityEvent(this.authDb, {
      userId: user.id,
      event: 'impersonation.started',
      ip: meta.ip,
      userAgent: meta.userAgent,
      metadata: {
        staffName: c.staffName,
        ticketRef: c.ticketRef,
        tenantId: c.tenantId,
        endsAt: c.endsAt.toISOString(),
      },
    });
    return {
      token,
      expiresAt: c.endsAt,
      tenantId: c.tenantId,
      membershipId,
      user: { id: user.id, displayName: user.display_name },
    };
  }

  /**
   * Ends an impersonation now (staff ended it, it was revoked, or its time ran out).
   * Idempotent: a session already ended is left alone and not audited twice.
   */
  async end(
    impersonationId: string,
    by: { name: string; reason: string },
  ): Promise<{ ended: boolean }> {
    const s = await this.authDb
      .updateTable('identity.session')
      .set({ revoked_at: new Date() })
      .where('impersonation_id', '=', impersonationId)
      .where('revoked_at', 'is', null)
      .returning(['user_id', 'restricted_tenant_id'])
      .executeTakeFirst();
    if (!s?.restricted_tenant_id) return { ended: false };
    await this.tenantDb.runAsPlatform(s.restricted_tenant_id, async (trx) => {
      const m = await trx
        .selectFrom('app.membership')
        .select('id')
        .where('user_id', '=', s.user_id)
        .executeTakeFirst();
      await this.audit.record(
        trx,
        null,
        'impersonation.ended',
        m ? { type: 'membership', id: m.id } : null,
        {
          impersonationId,
          endedBy: by.name,
          reason: by.reason,
        },
      );
    });
    await recordSecurityEvent(this.authDb, {
      userId: s.user_id,
      event: 'impersonation.ended',
      metadata: { reason: by.reason },
    });
    return { ended: true };
  }
}

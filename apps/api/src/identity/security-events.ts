import { type RegionDb } from '../infra/database';

export type SecurityEventName =
  | 'login.failed'
  | 'login.first_factor'
  | 'login.mfa_passed'
  | 'login.mfa_failed'
  | 'session.created'
  | 'session.revoked'
  | 'otp.sent'
  | 'password.changed'
  | 'mfa.enrolled'
  | 'mfa.passkey_added'
  | 'mfa.passkey_removed'
  | 'mfa.recovery_codes_generated'
  | 'mfa.recovery_code_used'
  | 'impersonation.started'
  | 'impersonation.ended';

export async function recordSecurityEvent(
  authDb: RegionDb,
  e: {
    userId: string | null;
    event: SecurityEventName;
    ip?: string | null;
    userAgent?: string | null;
    metadata?: Record<string, unknown>;
  },
): Promise<void> {
  await authDb
    .insertInto('identity.security_event')
    .values({
      user_id: e.userId,
      event: e.event,
      ip: e.ip ?? null,
      user_agent: e.userAgent ?? null,
      metadata: JSON.stringify(e.metadata ?? {}),
    })
    .execute();
}

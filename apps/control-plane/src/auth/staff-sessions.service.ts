import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { type AuthMethod, generateToken, hashToken } from '@edusaas/identity';
import { CONTROL_ENV, type ControlEnv } from '../env';
import { CONTROL_DB, type ControlDb } from '../infra/tokens';

export interface AuthenticatedStaff {
  staffId: string;
  email: string;
  displayName: string;
  status: 'invited' | 'active' | 'disabled';
  sessionId: string;
  amr: string[];
  permissions: ReadonlySet<string>;
}

/** Staff sessions (ADR 0004): 12 hours at most, 60 minutes idle, revoked on disable. */
@Injectable()
export class StaffSessions {
  constructor(
    @Inject(CONTROL_ENV) private readonly env: ControlEnv,
    @Inject(CONTROL_DB) private readonly db: ControlDb,
  ) {}

  async create(
    staffId: string,
    amr: AuthMethod[],
    meta: { ip: string | null; userAgent: string | null },
  ): Promise<{ token: string; expiresAt: Date }> {
    const token = generateToken();
    const expiresAt = new Date(Date.now() + this.env.STAFF_SESSION_MAX_HOURS * 3_600_000);
    await this.db
      .insertInto('platform.staff_session')
      .values({
        staff_id: staffId,
        token_hash: hashToken(token),
        amr,
        ip: meta.ip,
        user_agent: meta.userAgent?.slice(0, 500) ?? null,
        expires_at: expiresAt,
      })
      .execute();
    await this.db
      .updateTable('platform.staff')
      .set({ last_sign_in_at: new Date() })
      .where('id', '=', staffId)
      .execute();
    return { token, expiresAt };
  }

  async authenticate(token: string): Promise<AuthenticatedStaff | null> {
    const idleCutoff = new Date(Date.now() - this.env.STAFF_SESSION_IDLE_MINUTES * 60_000);
    const s = await this.db
      .updateTable('platform.staff_session as ss')
      .set({ last_seen_at: new Date() })
      .from('platform.staff as st')
      .whereRef('st.id', '=', 'ss.staff_id')
      .where('ss.token_hash', '=', hashToken(token))
      .where('ss.revoked_at', 'is', null)
      .where('ss.expires_at', '>', new Date())
      .where('ss.last_seen_at', '>', idleCutoff)
      .where('st.status', '<>', 'disabled')
      .returning([
        'ss.id as session_id',
        'ss.amr',
        'st.id as staff_id',
        'st.email',
        'st.display_name',
        'st.status',
      ])
      .executeTakeFirst();
    if (!s) return null;
    return {
      staffId: s.staff_id,
      email: s.email,
      displayName: s.display_name,
      status: s.status,
      sessionId: s.session_id,
      amr: s.amr,
      permissions: await this.permissionsOf(s.staff_id),
    };
  }

  /** Union of the permissions of the staff member's enabled roles. */
  async permissionsOf(staffId: string): Promise<Set<string>> {
    const rows = await this.db
      .selectFrom('platform.staff_role as sr')
      .innerJoin('platform.role as r', 'r.id', 'sr.role_id')
      .innerJoin('platform.role_permission as rp', 'rp.role_id', 'r.id')
      .select('rp.permission_key')
      .distinct()
      .where('sr.staff_id', '=', staffId)
      .where('r.enabled', '=', true)
      .execute();
    return new Set(rows.map((r) => r.permission_key));
  }

  /** After enrolling a factor in an enrollment-only session. */
  async addMethod(sessionId: string, method: AuthMethod): Promise<void> {
    await sql`update platform.staff_session set amr = array_append(amr, ${method})
              where id = ${sessionId} and not (${method} = any(amr))`.execute(this.db);
  }

  async revoke(sessionId: string): Promise<void> {
    await this.db
      .updateTable('platform.staff_session')
      .set({ revoked_at: new Date() })
      .where('id', '=', sessionId)
      .where('revoked_at', 'is', null)
      .execute();
  }

  async revokeAll(staffId: string, exceptSessionId?: string): Promise<void> {
    await this.db
      .updateTable('platform.staff_session')
      .set({ revoked_at: new Date() })
      .where('staff_id', '=', staffId)
      .where('revoked_at', 'is', null)
      .$if(!!exceptSessionId, (q) => q.where('id', '<>', exceptSessionId!))
      .execute();
  }
}

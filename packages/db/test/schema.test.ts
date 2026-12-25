import { randomUUID } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import { createTestDatabase, type TestDatabase } from '@edusaas/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkRls, createDb, migrate, withTenant } from '../src/index';
import { migratedDatabase } from './helpers';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = Kysely<any>;

async function createUser(auth: Db, name: string, email: string): Promise<string> {
  const { rows } = await sql<{ id: string }>`
    insert into identity.user_account (person_id, display_name, email, password_hash, is_home_region)
    values (${randomUUID()}, ${name}, ${email}, 'argon2-hash-placeholder', true) returning id`.execute(
    auth,
  );
  return rows[0]!.id;
}

async function createTenant(owner: Db, subdomain: string) {
  const tenantId = randomUUID();
  return withTenant(owner, { tenantId, actorType: 'system' }, async (trx) => {
    await sql`insert into app.tenant (tenant_id, name, subdomain, org_type, country, timezone, currency)
      values (${tenantId}, ${subdomain}, ${subdomain}, 'school', 'IN', 'Asia/Kolkata', 'INR')`.execute(
      trx,
    );
    const branch = (
      await sql<{
        id: string;
      }>`insert into app.branch (tenant_id, name) values (${tenantId}, 'Main') returning id`.execute(
        trx,
      )
    ).rows[0]!.id;
    const group = (
      await sql<{ id: string }>`insert into app.academic_group (tenant_id, branch_id, kind, name)
        values (${tenantId}, ${branch}, 'class', 'Class 6') returning id`.execute(trx)
    ).rows[0]!.id;
    const role = (
      await sql<{
        id: string;
      }>`insert into app.role (tenant_id, name, default_scope, allowed_scopes)
        values (${tenantId}, 'Teacher', 'group', '{group}') returning id`.execute(trx)
    ).rows[0]!.id;
    return { tenantId, branch, group, role };
  });
}

async function addMember(owner: Db, tenantId: string, userId: string): Promise<string> {
  return withTenant(
    owner,
    { tenantId, actorType: 'system' },
    async (trx) =>
      (
        await sql<{
          id: string;
        }>`insert into app.membership (tenant_id, user_id) values (${tenantId}, ${userId}) returning id`.execute(
          trx,
        )
      ).rows[0]!.id,
  );
}

describe('global (control-plane) database', () => {
  let db: TestDatabase;
  beforeAll(async () => {
    db = await createTestDatabase({
      label: 'global',
      prepare: async (owner) => {
        const r = await migrate(owner, 'global', 'latest');
        if (r.error) throw r.error;
      },
    });
  });
  afterAll(async () => db?.destroy());

  it('passes the RLS check', async () => {
    expect(await checkRls(db.owner)).toEqual([]);
  });

  it('accepts only identifier HMACs, never plain identifiers', async () => {
    const person = (
      await sql<{
        id: string;
      }>`insert into platform.person (home_region) values ('in') returning id`.execute(db.owner)
    ).rows[0]!.id;
    await expect(
      sql`insert into platform.person_identifier (identifier_hmac, person_id, kind) values ('asha@example.com', ${person}, 'email')`.execute(
        db.owner,
      ),
    ).rejects.toThrow(/check constraint/);
  });

  describe('admin console tables (ADR 0004)', () => {
    let edge: Db;
    let control: Db;
    beforeAll(() => {
      edge = createDb({ connectionString: db.url('edusaas_edge') });
      control = createDb({ connectionString: db.url('edusaas_control') });
    });
    afterAll(async () => {
      await edge?.destroy();
      await control?.destroy();
    });

    it('keeps staff credentials, flags and audit away from the public sign-in service', async () => {
      for (const t of [
        'staff',
        'staff_session',
        'staff_totp',
        'role',
        'feature_flag',
        'impersonation',
        'break_glass',
        'audit_log',
      ]) {
        await expect(
          sql`select 1 from ${sql.raw('platform.' + t)} limit 1`.execute(edge),
          t,
        ).rejects.toThrow(/permission denied/);
      }
      // The edge still runs the directory.
      await sql`select 1 from platform.tenant_directory limit 1`.execute(edge);
      await sql`select 1 from platform.person_sso limit 1`.execute(edge);
    });

    it("lets the console change only a tenant's status and console fields", async () => {
      const tenantId = randomUUID();
      await sql`insert into platform.tenant_directory (tenant_id, region, subdomain, org_type) values (${tenantId}, 'in', 'acme', 'school')`.execute(
        edge,
      );
      await sql`update platform.tenant_directory set status = 'suspended', updated_at = now() where tenant_id = ${tenantId}`.execute(
        control,
      );
      await expect(
        sql`update platform.tenant_directory set region = 'us' where tenant_id = ${tenantId}`.execute(
          control,
        ),
      ).rejects.toThrow(/permission denied/);
      await expect(
        sql`delete from platform.tenant_directory where tenant_id = ${tenantId}`.execute(control),
      ).rejects.toThrow(/permission denied/);
    });

    it('chains the platform audit log, which nobody can edit or write directly', async () => {
      for (const action of ['staff.invited', 'tenant.suspended']) {
        await sql`select platform.append_audit('staff', null, 'Asha', ${action}, 'tenant', 't1', null, '{}'::jsonb, '10.0.0.1'::inet)`.execute(
          control,
        );
      }
      expect(
        (
          await sql<{ b: string | null }>`select platform.verify_audit_chain() as b`.execute(
            control,
          )
        ).rows[0]!.b,
      ).toBeNull();
      await expect(
        sql`insert into platform.audit_log (seq, occurred_at, actor_type, action, hash) values (99, now(), 'system', 'x', '\\x00')`.execute(
          control,
        ),
      ).rejects.toThrow(/permission denied/);
      await expect(
        sql`update platform.audit_log set action = 'y'`.execute(db.owner),
      ).rejects.toThrow(/append-only/);
      await expect(sql`delete from platform.audit_log`.execute(db.owner)).rejects.toThrow(
        /append-only/,
      );
    });

    it('refuses an impersonation or break-glass approval by the requester', async () => {
      const staff = (
        await sql<{
          id: string;
        }>`insert into platform.staff (email, display_name, status) values ('agent@ops.test', 'Agent', 'active') returning id`.execute(
          control,
        )
      ).rows[0]!.id;
      const person = (
        await sql<{
          id: string;
        }>`insert into platform.person (home_region) values ('in') returning id`.execute(db.owner)
      ).rows[0]!.id;
      const tenantId = randomUUID();
      await sql`insert into platform.tenant_directory (tenant_id, region, subdomain, org_type) values (${tenantId}, 'in', 'beta', 'school')`.execute(
        edge,
      );
      const imp = (
        await sql<{
          id: string;
        }>`insert into platform.impersonation (requested_by, tenant_id, region, target_person_id, target_identifier_masked, ticket_ref, reason, duration_minutes)
        values (${staff}, ${tenantId}, 'in', ${person}, 'a***@x.test', 'T-1', 'Customer cannot see marks', 30) returning id`.execute(
          control,
        )
      ).rows[0]!.id;
      await expect(
        sql`update platform.impersonation set status = 'approved', decided_by = ${staff} where id = ${imp}`.execute(
          control,
        ),
      ).rejects.toThrow(/check constraint/);
      const bg = (
        await sql<{
          id: string;
        }>`insert into platform.break_glass (requested_by, tenant_id, ticket_ref, reason, duration_minutes)
        values (${staff}, ${tenantId}, 'INC-1', 'Debugging a failed import', 60) returning id`.execute(
          control,
        )
      ).rows[0]!.id;
      await expect(
        sql`update platform.break_glass set status = 'approved', decided_by = ${staff} where id = ${bg}`.execute(
          control,
        ),
      ).rejects.toThrow(/check constraint/);
    });
  });
});

describe('regional database', () => {
  let ctx: Awaited<ReturnType<typeof migratedDatabase>>;
  let a: Awaited<ReturnType<typeof createTenant>>;
  let b: Awaited<ReturnType<typeof createTenant>>;
  let teacherA: string;
  let userB: string;
  let memberA: string;

  beforeAll(async () => {
    ctx = await migratedDatabase('region');
    a = await createTenant(ctx.owner, 'school-a');
    b = await createTenant(ctx.owner, 'school-b');
    teacherA = await createUser(ctx.auth, 'Teacher A', 'teacher.a@example.com');
    userB = await createUser(ctx.auth, 'Person B', 'person.b@example.com');
    memberA = await addMember(ctx.owner, a.tenantId, teacherA);
    await addMember(ctx.owner, b.tenantId, userB);
  });
  afterAll(async () => ctx?.destroy());

  it('passes the RLS check', async () => {
    expect(await checkRls(ctx.owner)).toEqual([]);
  });

  it('composite foreign keys stop a row pointing at another tenant', async () => {
    await expect(
      withTenant(ctx.app, { tenantId: a.tenantId, actorType: 'user' }, (trx) =>
        sql`insert into app.role_assignment (tenant_id, membership_id, role_id, scope_type, group_id)
            values (${a.tenantId}, ${memberA}, ${a.role}, 'group', ${b.group})`.execute(trx),
      ),
    ).rejects.toThrow(/foreign key/);
  });

  it('role assignment scope columns must match the scope type', async () => {
    await expect(
      withTenant(ctx.app, { tenantId: a.tenantId, actorType: 'user' }, (trx) =>
        sql`insert into app.role_assignment (tenant_id, membership_id, role_id, scope_type, group_id)
            values (${a.tenantId}, ${memberA}, ${a.role}, 'tenant', ${a.group})`.execute(trx),
      ),
    ).rejects.toThrow(/check constraint/);
  });

  it('tenant requests read member profiles of their own tenant only, never credentials', async () => {
    const names = await withTenant(
      ctx.app,
      { tenantId: a.tenantId, userId: teacherA, actorType: 'user' },
      (trx) =>
        sql<{
          display_name: string;
        }>`select display_name from identity.user_account order by 1`.execute(trx),
    );
    expect(names.rows.map((r) => r.display_name)).toEqual(['Teacher A']);

    await expect(
      withTenant(ctx.app, { tenantId: a.tenantId, actorType: 'user' }, (trx) =>
        sql`select password_hash from identity.user_account`.execute(trx),
      ),
    ).rejects.toThrow(/permission denied/);
  });

  it('the app role cannot touch sessions or MFA secrets', async () => {
    await expect(sql`select * from identity.session`.execute(ctx.app)).rejects.toThrow(
      /permission denied/,
    );
    await expect(sql`select * from identity.mfa_factor`.execute(ctx.app)).rejects.toThrow(
      /permission denied/,
    );
  });

  it('the auth role resolves tenants and sees only the signed-in user’s memberships', async () => {
    const tenants = await sql<{
      subdomain: string;
    }>`select subdomain from app.tenant order by 1`.execute(ctx.auth);
    expect(tenants.rows.map((r) => r.subdomain)).toEqual(['school-a', 'school-b']);

    const own = await ctx.auth.transaction().execute(async (trx) => {
      await sql`select set_config('app.user_id', ${teacherA}, true)`.execute(trx);
      return sql<{ tenant_id: string }>`select tenant_id from app.membership`.execute(trx);
    });
    expect(own.rows.map((r) => r.tenant_id)).toEqual([a.tenantId]);

    const none = await sql`select * from app.membership`.execute(ctx.auth);
    expect(none.rows).toEqual([]);
  });

  describe('audit log', () => {
    const append = (tenantId: string, action: string) =>
      withTenant(ctx.app, { tenantId, userId: teacherA, actorType: 'user' }, (trx) =>
        sql<{
          seq: string;
        }>`select app.append_audit(${action}, 'role', 'r1', '{"k":1}'::jsonb, '10.0.0.1'::inet, ${memberA}) as seq`.execute(
          trx,
        ),
      );
    const verify = (tenantId: string) =>
      withTenant(
        ctx.app,
        { tenantId, actorType: 'user' },
        async (trx) =>
          (
            await sql<{ broken: string | null }>`select app.verify_audit_chain() as broken`.execute(
              trx,
            )
          ).rows[0]!.broken,
      );

    it('chains entries per tenant and verifies', async () => {
      await append(a.tenantId, 'role.created');
      await append(a.tenantId, 'role.updated');
      await append(b.tenantId, 'role.created');
      const third = await append(a.tenantId, 'role.deleted');
      expect(Number(third.rows[0]!.seq)).toBe(3);
      expect(await verify(a.tenantId)).toBeNull();
      expect(await verify(b.tenantId)).toBeNull();
    });

    it('is append-only for the app role and even for the owner', async () => {
      await expect(
        withTenant(ctx.app, { tenantId: a.tenantId, actorType: 'user' }, (trx) =>
          sql`insert into app.audit_log (tenant_id, seq, occurred_at, actor_type, action, hash)
              values (${a.tenantId}, 99, now(), 'user', 'forged', '\\x00')`.execute(trx),
        ),
      ).rejects.toThrow(/permission denied/);
      await expect(
        withTenant(ctx.owner, { tenantId: a.tenantId, actorType: 'system' }, (trx) =>
          sql`update app.audit_log set action = 'nothing to see' where seq = 2`.execute(trx),
        ),
      ).rejects.toThrow(/append-only/);
    });

    it('detects tampering', async () => {
      await withTenant(ctx.owner, { tenantId: a.tenantId, actorType: 'system' }, async (trx) => {
        await sql`alter table app.audit_log disable trigger audit_log_append_only`.execute(trx);
        await sql`update app.audit_log set metadata = '{"k":2}' where tenant_id = ${a.tenantId} and seq = 2`.execute(
          trx,
        );
        await sql`alter table app.audit_log enable trigger audit_log_append_only`.execute(trx);
      });
      expect(Number(await verify(a.tenantId))).toBe(2);
      expect(await verify(b.tenantId)).toBeNull();
    });

    it('refuses to write without a tenant in context', async () => {
      await expect(
        sql`select app.append_audit('x', null, null, '{}', null, null)`.execute(ctx.app),
      ).rejects.toThrow(/no tenant/);
    });
  });
});

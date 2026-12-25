import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { createTestDatabase, type TestDatabase } from '@edusaas/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../src/index';

/**
 * The Phase 12 migration (ADR 0014 section 7) gives schools that already exist the new
 * role templates, and devices.manage to their owner and manager roles; its down
 * migration takes them away again.
 */
describe('Phase 12 role seeding for existing tenants', () => {
  let db: TestDatabase;
  const school = randomUUID();
  const tutor = randomUUID();

  beforeAll(async () => {
    db = await createTestDatabase({ label: 'p12roles' });
  });
  afterAll(async () => db?.destroy());

  /** Runs as the owner inside one tenant, as forced RLS requires. */
  const inTenant = <T>(tenantId: string, fn: (trx: typeof db.owner) => Promise<T>) =>
    db.owner.transaction().execute(async (trx) => {
      await sql`select set_config('app.tenant_id', ${tenantId}, true)`.execute(trx);
      return fn(trx as unknown as typeof db.owner);
    });

  const roles = (tenantId: string) =>
    inTenant(
      tenantId,
      async (trx) =>
        (
          await sql<{ template_key: string; perms: string[] }>`
          select r.template_key, coalesce(array_agg(p.permission_key order by p.permission_key)
                 filter (where p.permission_key is not null), '{}') as perms
            from app.role r left join app.role_permission p on p.role_id = r.id
           group by r.template_key order by r.template_key`.execute(trx)
        ).rows,
    );

  const PHASE12 = '2026_12_24_0008_transport_hostel_library_devices';
  /** Steps down until the Phase 12 migration is undone, whatever migrations came after it. */
  const downBeforePhase12 = async () => {
    for (;;) {
      const { rows } = await sql<{ name: string | null }>`
        select max(name) as name from meta.kysely_migration`.execute(db.owner);
      if ((rows[0]?.name ?? '') < PHASE12) return;
      expect((await migrate(db.owner, 'region', 'down')).error).toBeUndefined();
    }
  };

  it('seeds institutions only, keeps custom roles, and rolls back', async () => {
    expect((await migrate(db.owner, 'region', 'latest')).error).toBeUndefined();
    await downBeforePhase12();

    for (const [id, type] of [
      [school, 'school'],
      [tutor, 'individual'],
    ] as const)
      await inTenant(id, async (trx) => {
        await sql`insert into app.tenant (tenant_id, name, subdomain, org_type, country, timezone, currency)
          values (${id}, ${`T ${type}`}, ${`t-${type}`}, ${type}, 'IN', 'Asia/Kolkata', 'INR')`.execute(
          trx,
        );
        for (const key of ['org_owner', 'manager'])
          await sql`insert into app.role (tenant_id, template_key, name, default_scope, allowed_scopes)
            values (${id}, ${key}, ${key}, 'tenant', '{tenant}')`.execute(trx);
        // A custom role already called "Driver" is left alone.
        if (type === 'school')
          await sql`insert into app.role (tenant_id, name, default_scope, allowed_scopes)
            values (${id}, 'Driver', 'self', '{self}')`.execute(trx);
      });

    expect((await migrate(db.owner, 'region', 'up')).error).toBeUndefined();
    const seeded = await roles(school);
    expect(seeded.map((r) => r.template_key)).toEqual([
      'librarian',
      'manager',
      'org_owner',
      'transport_manager',
      'warden',
      null,
    ]);
    expect(seeded.find((r) => r.template_key === 'org_owner')!.perms).toContain('devices.manage');
    expect(seeded.find((r) => r.template_key === 'warden')!.perms).toEqual([
      'hostel.manage',
      'hostel.view',
      'org.structure.view',
      'students.view',
      'visitors.manage',
    ]);
    // The custom "Driver" kept its name and got no permissions.
    expect(seeded.find((r) => r.template_key === null)!.perms).toEqual([]);
    // A tutor gets no institution roles, only devices.manage on the owner.
    expect((await roles(tutor)).map((r) => r.template_key)).toEqual(['manager', 'org_owner']);

    expect((await migrate(db.owner, 'region', 'down')).error).toBeUndefined();
    const after = await roles(school);
    expect(after.map((r) => r.template_key)).toEqual(['manager', 'org_owner', null]);
    expect(after.flatMap((r) => r.perms)).not.toContain('devices.manage');
    expect((await migrate(db.owner, 'region', 'latest')).error).toBeUndefined();
  });
});

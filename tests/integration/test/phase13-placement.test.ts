import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  compareTenant,
  copyTenant,
  migrate,
  moveTenant,
  readRoute,
  restoreTenant,
  setRoute,
  tenantTables,
} from '@edusaas/db';
import { createTestDatabase, type TestDatabase } from '@edusaas/testing';
import { LoginService } from '../../../apps/api/src/identity/login.service';
import { TenantPools } from '../../../apps/api/src/tenancy/tenant-pools.service';
import { TenantResolver } from '../../../apps/api/src/tenancy/tenant-resolver.service';
import {
  api,
  mfaSession,
  type SchoolFixture,
  seedSchool,
  startWorld,
  type World,
} from '../src/harness';

type Client = ReturnType<typeof api>;
type AnyDb = TestDatabase['owner'];

/** Rows of one tenant in one table, read as the owner inside the tenant's RLS context. */
async function countIn(db: AnyDb, tenantId: string, table: string, where = 'true') {
  return db.transaction().execute(async (trx) => {
    await sql`select set_config('app.tenant_id', ${tenantId}, true)`.execute(trx);
    const r = await sql<{ n: string }>`
      select count(*) as n from ${sql.raw(table)} where tenant_id = ${tenantId} and ${sql.raw(where)}`.execute(
      trx,
    );
    return Number(r.rows[0]!.n);
  });
}

/** Phase 13 (ADR 0015 sections 2 and 4): Enterprise dedicated databases, tenant move and restore. */
describe('Phase 13: tenant placement, move and restore', () => {
  let world: World;
  let school: SchoolFixture;
  let other: SchoolFixture;
  let owner: Client;
  let shared: AnyDb;
  let ent: AnyDb;
  let backup: TestDatabase | undefined;

  const refresh = async (tenantId: string) => {
    world.regions.in.app.get(TenantResolver).invalidate(tenantId);
    world.regions.in.app.get(TenantPools).invalidate(tenantId);
  };

  beforeAll(async () => {
    world = await startWorld({ dedicated: ['ent1'] });
    shared = world.regions.in.db.owner;
    ent = world.dedicated.ent1!.owner;
    school = await seedSchool(world.regions.in, 'p13ent', 'owner@p13ent.test');
    other = await seedSchool(world.regions.in, 'p13stay', 'owner@p13stay.test');
    owner = api(
      world,
      'in',
      (await mfaSession(world, school.ownerEmail, 'in')).token,
      school.tenantId,
    );
    // Some data of several kinds before the move: a member, a student with a guardian, staff.
    await owner
      .post('/v1/members', {
        identifier: 'teacher@p13ent.test',
        displayName: 'Before Move',
        assignments: [
          {
            roleId: school.roleIds.class_teacher,
            scope: { type: 'group', groupId: school.section8A },
          },
        ],
      })
      .expect(201);
    await owner
      .post('/v1/students', {
        fullName: 'Ishaan Before',
        groupId: school.section8A,
        guardians: [{ fullName: 'Parent', phone: '+91 9876511111', relationship: 'mother' }],
      })
      .expect(201);
    await owner
      .post('/v1/staff', { branchId: school.mainBranch, fullName: 'Staff Before' })
      .expect(201);
  }, 240_000);
  afterAll(async () => {
    await backup?.destroy();
    await world?.close();
  });

  it('finds every tenant table in the catalogue; routing data is never copied', async () => {
    const tables = (await tenantTables(shared)).map((t) => t.name);
    expect(tables).toContain('app.tenant');
    expect(tables).toContain('app.membership');
    expect(tables).toContain('app.audit_log');
    expect(tables).toContain('app.api_key');
    expect(tables).not.toContain('app.tenant_route');
    expect(tables.length).toBeGreaterThan(100);
  });

  it('a dry run copies nothing and reports what would move', async () => {
    const r = await moveTenant({
      tenantId: school.tenantId,
      routing: shared,
      source: shared,
      target: ent,
      targetKey: 'ent1',
      dryRun: true,
      waitMs: 0,
    });
    expect(r.switched).toBe(false);
    const students = r.check.find((c) => c.name === 'app.student')!;
    expect(students.source.rows).toBe(4);
    expect(students.target.rows).toBe(0);
    expect(await countIn(ent, school.tenantId, 'app.student')).toBe(0);
  });

  it('moves a tenant into its dedicated database: every table matches, requests follow it', async () => {
    const studentsBefore = (await owner.get('/v1/students').expect(200)).body;
    const log: string[] = [];
    const r = await moveTenant({
      tenantId: school.tenantId,
      routing: shared,
      source: shared,
      target: ent,
      targetKey: 'ent1',
      waitMs: 0,
      purgeSource: true,
      onRouteChange: () => refresh(school.tenantId),
      log: (l) => log.push(l),
    });
    expect(r.switched).toBe(true);
    expect(r.check.every((c) => c.same)).toBe(true);
    expect(r.copy!.rows).toBeGreaterThan(50);
    // Members' profiles were mirrored, never their credentials.
    expect(r.copy!.profiles).toBe(2);
    const mirrored = await ent
      .selectFrom('identity.user_account')
      .select(['display_name', 'password_hash', 'is_home_region'])
      .execute();
    expect(mirrored.map((m) => m.display_name).sort()).toEqual(['Before Move', 'School Owner']);
    expect(mirrored.every((m) => m.password_hash === null && m.is_home_region === false)).toBe(
      true,
    );
    expect(await readRoute(shared, school.tenantId)).toEqual({
      database_key: 'ent1',
      maintenance: false,
    });
    expect(log).toContain('maintenance on: requests are read-only');

    // The old copy is gone except the tenant row that routes to the new one.
    expect(await countIn(shared, school.tenantId, 'app.student')).toBe(0);
    expect(await countIn(shared, school.tenantId, 'app.tenant')).toBe(1);

    // Same answers as before, now from the dedicated database; the audit chain is intact there.
    expect((await owner.get('/v1/students').expect(200)).body).toEqual(studentsBefore);
    const chain = await ent.transaction().execute(async (trx) => {
      await sql`select set_config('app.tenant_id', ${school.tenantId}, true)`.execute(trx);
      return (
        await sql<{ ok: boolean }>`select app.verify_audit_chain() is null as ok`.execute(trx)
      ).rows[0]!.ok;
    });
    expect(chain).toBe(true);

    // New writes land in the dedicated database only.
    await owner
      .post('/v1/students', { fullName: 'Ishaan After', groupId: school.section8A })
      .expect(201);
    expect(await countIn(ent, school.tenantId, 'app.student', `full_name = 'Ishaan After'`)).toBe(
      1,
    );
    expect(await countIn(shared, school.tenantId, 'app.student')).toBe(0);

    // The other tenant is untouched and still served from the shared database.
    const otherOwner = api(
      world,
      'in',
      (await mfaSession(world, other.ownerEmail, 'in')).token,
      other.tenantId,
    );
    expect((await otherOwner.get('/v1/students').expect(200)).body.students.length).toBe(3);
    expect(await countIn(ent, other.tenantId, 'app.student')).toBe(0);
  });

  it('new members are mirrored before they join; the switcher lists the moved tenant once', async () => {
    await owner
      .post('/v1/members', {
        identifier: 'after@p13ent.test',
        displayName: 'After Move',
        assignments: [
          {
            roleId: school.roleIds.class_teacher,
            scope: { type: 'group', groupId: school.section8A },
          },
        ],
      })
      .expect(201);
    const members = (await owner.get('/v1/members').expect(200)).body;
    expect(JSON.stringify(members)).toContain('After Move');
    const person = await shared
      .selectFrom('identity.user_account')
      .select('person_id')
      .where('email', '=', school.ownerEmail)
      .executeTakeFirstOrThrow();
    const tenants = await world.regions.in.app.get(LoginService).membershipsOf(person.person_id);
    expect(tenants.filter((t) => t.tenantId === school.tenantId)).toHaveLength(1);
  });

  it('data jobs run on the dedicated database', async () => {
    const job = await owner.post('/v1/org/data/export').expect(201);
    await world.regions.in.jobs.idle();
    const rows = await countIn(
      ent,
      school.tenantId,
      'app.data_job',
      `control_request_id = '${job.body.id as string}' and status = 'succeeded'`,
    );
    expect(rows).toBe(1);
  });

  it('maintenance makes the tenant read-only: reads work, writes get 503', async () => {
    await setRoute(shared, school.tenantId, { maintenance: true });
    await refresh(school.tenantId);
    await owner.get('/v1/students').expect(200);
    const w = await owner
      .post('/v1/students', { fullName: 'Blocked', groupId: school.section8A })
      .expect(503);
    expect(w.body.error.code).toBe('tenant_maintenance');
    await setRoute(shared, school.tenantId, { maintenance: false });
    await refresh(school.tenantId);
    await owner
      .post('/v1/students', { fullName: 'Allowed again', groupId: school.section8A })
      .expect(201);
  });

  it('restores one tenant from a point-in-time copy, after a dry-run diff', async () => {
    // The "backup": another database at the same version, holding the tenant as it is now.
    backup = await createTestDatabase({
      label: 'pitr',
      prepare: async (db) => {
        const { error } = await migrate(db, 'region', 'latest');
        if (error) throw error;
      },
    });
    await copyTenant({ source: ent, target: backup.owner, tenantId: school.tenantId });
    const good = (await owner.get('/v1/students').expect(200)).body;

    // The incident: a student is added and one renamed by mistake.
    await owner.post('/v1/students', { fullName: 'Oops', groupId: school.section8A }).expect(201);
    const victim = good.students[0].id as string;
    await owner.patch(`/v1/students/${victim}`, { fullName: 'Renamed by mistake' }).expect(200);

    const dry = await restoreTenant({
      tenantId: school.tenantId,
      routing: shared,
      from: backup.owner,
      to: ent,
      dryRun: true,
    });
    const studentDiff = dry.diff.find((d) => d.name === 'app.student')!;
    expect(studentDiff.same).toBe(false);
    expect(dry.diff.find((d) => d.name === 'app.tenant')).toBeUndefined();

    const r = await restoreTenant({
      tenantId: school.tenantId,
      routing: shared,
      from: backup.owner,
      to: ent,
      waitMs: 0,
      onRouteChange: () => refresh(school.tenantId),
    });
    expect(r.check!.every((c) => c.same)).toBe(true);
    expect((await owner.get('/v1/students').expect(200)).body).toEqual(good);
    expect((await readRoute(shared, school.tenantId)).maintenance).toBe(false);
    // Nothing of another tenant changed.
    expect((await compareTenant(shared, shared, other.tenantId)).every((c) => c.same)).toBe(true);
  });

  it('refuses to copy between databases at different migrations', async () => {
    const empty = await createTestDatabase({ label: 'empty' });
    try {
      await expect(
        copyTenant({ source: ent, target: empty.owner, tenantId: school.tenantId }),
      ).rejects.toThrow(/different migrations/);
    } finally {
      await empty.destroy();
    }
  });
});

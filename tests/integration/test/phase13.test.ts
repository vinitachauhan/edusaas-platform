import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ipAllowed } from '../../../apps/api/src/api-keys/api-key-auth.service';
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

/** Phase 13 (ADR 0015): launch hardening. */
describe('Phase 13: launch hardening', () => {
  let world: World;
  let school: SchoolFixture;
  let other: SchoolFixture;
  let owner: Client;
  const ownerTotp: { totpSecret?: string } = {};

  const sys = <T>(
    fn: Parameters<World['regions']['in']['asSystem']>[1],
    tenantId = school.tenantId,
  ) => world.regions.in.asSystem(tenantId, fn) as Promise<T>;
  /** Calls made with an API key, the way an integration would. */
  const withKey = (key: string, tenantId = school.tenantId) => {
    const base = request(world.regions.in.url);
    const auth = <T extends request.Test>(t: T) =>
      t.set('authorization', `Bearer ${key}`).set('x-tenant-id', tenantId);
    return {
      get: (path: string) => auth(base.get(path)),
      post: (path: string, body: object = {}) => auth(base.post(path)).send(body),
    };
  };
  const createKey = async (body: Record<string, unknown>) =>
    (await owner.post('/v1/api-keys', { name: 'Integration', ...body }).expect(201)).body as {
      key: string;
      apiKey: { id: string; keyPrefix: string };
      permissions: string[];
      excluded: string[];
    };

  beforeAll(async () => {
    world = await startWorld();
    school = await seedSchool(world.regions.in, 'p13school', 'owner@p13school.test');
    other = await seedSchool(world.regions.in, 'p13other', 'owner@p13other.test');
    owner = api(
      world,
      'in',
      (await mfaSession(world, school.ownerEmail, 'in', ownerTotp)).token,
      school.tenantId,
    );
  }, 180_000);
  afterAll(async () => {
    await world?.close();
  });

  describe('Enterprise API keys', () => {
    it('matches addresses against the allowlist, IPv4 and IPv6', () => {
      expect(ipAllowed('203.0.113.9', [])).toBe(true);
      expect(ipAllowed('203.0.113.9', ['203.0.113.0/24'])).toBe(true);
      expect(ipAllowed('::ffff:203.0.113.9', ['203.0.113.0/24'])).toBe(true);
      expect(ipAllowed('198.51.100.1', ['203.0.113.0/24'])).toBe(false);
      expect(ipAllowed('2001:db8::5', ['2001:db8::/32'])).toBe(true);
      expect(ipAllowed('2001:db9::5', ['2001:db8::/32'])).toBe(false);
      expect(ipAllowed(null, ['203.0.113.0/24'])).toBe(false);
    });

    it('a branch key sees only its branch; the key is shown once and stored as a hash', async () => {
      const created = await createKey({
        name: 'North SIS sync',
        roleId: school.roleIds.principal,
        branchId: school.northBranch,
      });
      expect(created.key).toMatch(/^eak_[a-z0-9]{8}_[A-Za-z0-9_-]{43}$/);
      expect(created.key.startsWith(created.apiKey.keyPrefix)).toBe(true);
      expect(created.permissions).toContain('students.view');

      const list = await owner.get('/v1/api-keys').expect(200);
      expect(JSON.stringify(list.body)).not.toContain(created.key);
      const stored = await sys<{ key_hash: Buffer }[]>((trx) =>
        trx.selectFrom('app.api_key').select('key_hash').execute(),
      );
      expect(stored.every((r) => r.key_hash.length === 32)).toBe(true);

      const students = await withKey(created.key).get('/v1/students?limit=100').expect(200);
      const seen = (students.body.students as { id: string }[]).map((s) => s.id);
      expect(seen).toContain(school.northStudent);
      expect(seen).not.toContain(school.child);
      // The same scope check as a person's: a main-branch student is out of its reach.
      await withKey(created.key).get(`/v1/students/${school.child}`).expect(403);
    });

    it('never holds governance permissions, even with the org owner role', async () => {
      const created = await createKey({ roleId: school.roleIds.org_owner });
      expect(created.excluded).toEqual(
        expect.arrayContaining([
          'roles.manage',
          'members.manage',
          'api_keys.manage',
          'fees.refund',
        ]),
      );
      expect(created.permissions).not.toContain('roles.manage');
      const k = withKey(created.key);
      await k.get('/v1/students?limit=5').expect(200);
      expect(
        (
          await k
            .post('/v1/roles', { name: 'Shadow admin', permissions: ['roles.manage'] })
            .expect(403)
        ).body.error.code,
      ).toBe('forbidden');
      // Key management and person-only routes refuse keys outright.
      expect((await k.get('/v1/api-keys').expect(403)).body.error.code).toBe('not_for_api_keys');
      expect((await k.get('/v1/me').expect(403)).body.error.code).toBe('not_for_api_keys');

      // What it does is audited with the key as the actor.
      const staff = await k
        .post('/v1/staff', {
          fullName: 'Imported Teacher',
          email: 'imported@p13school.test',
          branchId: school.mainBranch,
          subjectIds: [],
        })
        .expect(201);
      const entries = await sys<
        {
          actor_type: string;
          actor_membership_id: string | null;
          metadata: Record<string, unknown>;
        }[]
      >((trx) =>
        trx
          .selectFrom('app.audit_log')
          .select(['actor_type', 'actor_membership_id', 'metadata'])
          .where('target_id', '=', staff.body.id)
          .execute(),
      );
      expect(entries.length).toBeGreaterThan(0);
      expect(entries[0]!.actor_type).toBe('api_key');
      expect(entries[0]!.actor_membership_id).toBeNull();
      expect(entries[0]!.metadata.apiKey).toEqual({ id: created.apiKey.id, name: 'Integration' });
    });

    it('refuses scopes a role does not allow and expiries beyond a year', async () => {
      expect(
        (
          await owner
            .post('/v1/api-keys', {
              name: 'Bad',
              roleId: school.roleIds.org_owner,
              branchId: school.mainBranch,
            })
            .expect(400)
        ).body.error.code,
      ).toBe('scope_not_allowed');
      expect(
        (
          await owner
            .post('/v1/api-keys', {
              name: 'Bad',
              roleId: school.roleIds.accountant,
              expiresAt: new Date(Date.now() + 400 * 86_400_000).toISOString(),
            })
            .expect(400)
        ).body.error.code,
      ).toBe('expires_too_late');
      await owner
        .post('/v1/api-keys', {
          name: 'Bad',
          roleId: school.roleIds.accountant,
          ipAllowlist: ['10.0.0.0/33'],
        })
        .expect(400);
    });

    it('the allowlist, expiry, rotation and revocation each cut a key off', async () => {
      const fenced = await createKey({
        roleId: school.roleIds.accountant,
        ipAllowlist: ['10.0.0.0/8'],
      });
      expect((await withKey(fenced.key).get('/v1/students').expect(403)).body.error.code).toBe(
        'ip_not_allowed',
      );
      const local = await createKey({
        roleId: school.roleIds.principal,
        branchId: school.mainBranch,
        ipAllowlist: ['127.0.0.0/8', '::1'],
      });
      await withKey(local.key).get('/v1/students?limit=1').expect(200);

      const expiring = await createKey({
        roleId: school.roleIds.principal,
        branchId: school.mainBranch,
      });
      await withKey(expiring.key).get('/v1/students?limit=1').expect(200);
      await sys((trx) =>
        trx
          .updateTable('app.api_key')
          .set({ expires_at: new Date(Date.now() - 1000) })
          .where('id', '=', expiring.apiKey.id)
          .execute(),
      );
      expect((await withKey(expiring.key).get('/v1/students').expect(401)).body.error.code).toBe(
        'api_key_expired',
      );

      const rotated = (await owner.post(`/v1/api-keys/${local.apiKey.id}/rotate`).expect(200)).body
        .key as string;
      await withKey(local.key).get('/v1/students?limit=1').expect(401);
      await withKey(rotated).get('/v1/students?limit=1').expect(200);
      await owner.post(`/v1/api-keys/${local.apiKey.id}/revoke`).expect(200);
      await withKey(rotated).get('/v1/students?limit=1').expect(401);
      await owner.post(`/v1/api-keys/${local.apiKey.id}/revoke`).expect(409);
    });

    it('each key has its own rate limit', async () => {
      const busy = await createKey({
        roleId: school.roleIds.principal,
        branchId: school.mainBranch,
      });
      const calm = await createKey({
        roleId: school.roleIds.principal,
        branchId: school.mainBranch,
      });
      const codes: number[] = [];
      // The test harness allows 40 a minute per key.
      for (let i = 0; i < 41; i++)
        codes.push((await withKey(busy.key).get('/v1/students?limit=1')).status);
      expect(codes.slice(0, 40).every((c) => c === 200)).toBe(true);
      expect(codes[40]).toBe(429);
      await withKey(calm.key).get('/v1/students?limit=1').expect(200);
    });

    it('a key works only in its own organisation and only on plans with API access', async () => {
      const created = await createKey({
        roleId: school.roleIds.principal,
        branchId: school.mainBranch,
      });
      // In another organisation the key does not exist.
      await withKey(created.key, other.tenantId).get('/v1/students').expect(401);

      const resolver = world.regions.in.app.get(TenantResolver);
      await sys((trx) =>
        trx
          .updateTable('app.tenant')
          .set({ features: ['custom_roles', 'multi_branch'] })
          .execute(),
      );
      resolver.invalidate(school.tenantId);
      try {
        expect((await withKey(created.key).get('/v1/students').expect(403)).body.error.code).toBe(
          'feature_not_in_plan',
        );
        expect((await owner.get('/v1/api-keys').expect(403)).body.error.code).toBe(
          'feature_not_in_plan',
        );
      } finally {
        await sys((trx) => trx.updateTable('app.tenant').set({ features: null }).execute());
        resolver.invalidate(school.tenantId);
      }
    });
  });

  describe('Custom domains', () => {
    const host = 'portal.p13school.org';
    const onHost = (path: string, h = host) =>
      request(world.regions.in.url)
        .get(path)
        .set('host', h)
        .set('authorization', `Bearer ${ownerToken}`);
    let ownerToken = '';

    it('is proven with a TXT record, then serves the organisation on that host', async () => {
      ownerToken = (await mfaSession(world, school.ownerEmail, 'in', ownerTotp)).token;
      expect((await owner.get('/v1/settings/custom-domain').expect(200)).body).toEqual({
        domain: null,
      });
      const bad = async (domain: string, code: string) =>
        expect(
          (await owner.put('/v1/settings/custom-domain', { domain }).expect(400)).body.error.code,
        ).toBe(code);
      await bad('p13school.localhost', 'domain_is_ours');
      await bad('p13school.org', 'use_a_subdomain');
      await bad('not a domain', 'validation_failed');

      const set = (
        await owner.put('/v1/settings/custom-domain', { domain: 'Portal.P13school.org' })
      ).body;
      expect(set.domain).toBe(host);
      expect(set.verified).toBe(false);
      const [txt, cname] = set.records;
      expect(txt).toMatchObject({ type: 'TXT', name: `_edusaas.${host}` });
      expect(txt.value).toMatch(/^edusaas-verify=[A-Za-z0-9_-]{32}$/);
      expect(cname).toEqual({ type: 'CNAME', name: host, value: 'custom.localhost' });

      // Not served before it is verified.
      expect((await onHost('/v1/students')).status).not.toBe(200);
      expect(
        (await owner.post('/v1/settings/custom-domain/verify').expect(409)).body.error.code,
      ).toBe('txt_not_found');
      world.dns.set(`_edusaas.${host}`, ['v=spf1 -all', txt.value]);
      const ok = (await owner.post('/v1/settings/custom-domain/verify').expect(200)).body;
      expect(ok.verified).toBe(true);

      // The host alone now names the organisation: no X-Tenant-Id header.
      const students = await onHost('/v1/students').expect(200);
      expect(students.body.students.length).toBeGreaterThan(0);

      // Another organisation cannot take it.
      const otherOwner = api(
        world,
        'in',
        (await mfaSession(world, other.ownerEmail, 'in')).token,
        other.tenantId,
      );
      expect(
        (await otherOwner.put('/v1/settings/custom-domain', { domain: host }).expect(409)).body
          .error.code,
      ).toBe('domain_taken');

      const audit = await sys<{ action: string }[]>((trx) =>
        trx
          .selectFrom('app.audit_log')
          .select('action')
          .where('action', 'like', 'custom_domain.%')
          .orderBy('seq')
          .execute(),
      );
      expect(audit.map((a) => a.action)).toEqual(['custom_domain.set', 'custom_domain.verified']);

      // Removing it stops serving the host at once.
      await owner.delete('/v1/settings/custom-domain').expect(204);
      expect((await onHost('/v1/students')).status).not.toBe(200);
      expect((await owner.get('/v1/settings/custom-domain').expect(200)).body.domain).toBeNull();
    });

    it('is an Enterprise feature', async () => {
      const resolver = world.regions.in.app.get(TenantResolver);
      await sys((trx) =>
        trx
          .updateTable('app.tenant')
          .set({ features: ['api_access'] })
          .execute(),
      );
      resolver.invalidate(school.tenantId);
      try {
        expect((await owner.get('/v1/settings/custom-domain').expect(403)).body.error.code).toBe(
          'feature_not_in_plan',
        );
      } finally {
        await sys((trx) => trx.updateTable('app.tenant').set({ features: null }).execute());
        resolver.invalidate(school.tenantId);
      }
    });
  });

  describe('Legal acceptance', () => {
    it('records which version of the DPA the organisation accepted, once, by whom', async () => {
      const before = (await owner.get('/v1/settings/legal').expect(200)).body;
      // An Indian school: the DPA only (the US student-privacy terms are for US schools).
      expect(before.documents.map((d: { key: string }) => d.key)).toEqual(['dpa']);
      expect(before.outstanding).toBe(1);
      const dpa = before.documents[0];
      expect(dpa.path).toMatch(/^\/legal\/dpa-\d{4}-\d{2}-\d{2}\.html$/);

      const stale = await owner
        .post('/v1/settings/legal/accept', { document: 'dpa', version: '2020-01-01' })
        .expect(409);
      expect(stale.body.error.code).toBe('version_changed');
      await owner
        .post('/v1/settings/legal/accept', { document: 'us_student_privacy', version: dpa.version })
        .expect(400);
      const ok = await owner
        .post('/v1/settings/legal/accept', { document: 'dpa', version: dpa.version })
        .expect(201);
      expect(ok.body.accepted.by).toBe('School Owner');
      const again = await owner
        .post('/v1/settings/legal/accept', { document: 'dpa', version: dpa.version })
        .expect(409);
      expect(again.body.error.code).toBe('already_accepted');

      const after = (await owner.get('/v1/settings/legal').expect(200)).body;
      expect(after.outstanding).toBe(0);
      expect(after.documents[0].accepted.by).toBe('School Owner');
      // The record cannot be edited, even by the application role.
      await expect(
        sys((trx) =>
          trx.updateTable('app.legal_acceptance').set({ version: '2020-01-01' }).execute(),
        ),
      ).rejects.toThrow(/permission denied/);
    });
  });
});

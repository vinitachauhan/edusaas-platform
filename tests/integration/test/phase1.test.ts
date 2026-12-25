import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getTemplate, PERMISSIONS } from '@edusaas/permissions';
import {
  api,
  type CoachingFixture,
  linkGuardian,
  otpLogin,
  mfaSession,
  regionSession,
  type SchoolFixture,
  seedCoaching,
  seedSchool,
  startWorld,
  type World,
} from '../src/harness';

/**
 * Phase 1 exit criteria (IMPLEMENTATION_PLAN §Phase 1), end to end over HTTP:
 *   - two tenants in two regions
 *   - a parent with a child in each sees both in the tenant switcher
 *   - VP + Maths teacher: union of roles, each at its own scope
 *   - a Class Rep grant and revoke, audited, chain intact
 *   - MFA-required roles, escalation and lockout guards
 */
describe('Phase 1: identity, tenancy and authorization across regions', () => {
  let world: World;
  let school: SchoolFixture;
  let coaching: CoachingFixture;
  let schoolOwner: { token: string; totpSecret: string };
  const schoolOwnerMfa: { totpSecret?: string } = {};
  const PARENT = 'parent@example.test';

  beforeAll(async () => {
    world = await startWorld();
    school = await seedSchool(world.regions.in, 'greenfield', 'owner@greenfield.test');
    coaching = await seedCoaching(world.regions.us, 'apex', 'owner@apex.test');
  });
  afterAll(async () => world?.close());

  describe('Org Owner and two-step verification', () => {
    it('blocks an owner without MFA from tenant data, then allows it after enrolment', async () => {
      const login = await otpLogin(world, school.ownerEmail);
      const token = await regionSession(world, login, 'in');
      const before = await api(world, 'in', token, school.tenantId).get('/v1/tenant').expect(403);
      expect(before.body.error.code).toBe('mfa_required');

      schoolOwner = await mfaSession(world, school.ownerEmail, 'in', schoolOwnerMfa);
      const after = await api(world, 'in', schoolOwner.token, school.tenantId)
        .get('/v1/tenant')
        .expect(200);
      expect(after.body.tenant).toMatchObject({
        id: school.tenantId,
        orgType: 'school',
        country: 'IN',
      });
      expect(after.body.permissions['roles.manage']).toEqual(['tenant']);
    });

    it('asks for the TOTP code at the next sign-in', async () => {
      const edge = request(world.edge.url);
      const start = await edge
        .post('/v1/login/otp/start')
        .send({ identifier: school.ownerEmail })
        .expect(200);
      const code = world.regions.in.messages.lastTo(school.ownerEmail)!.params.code!;
      const verify = await edge
        .post('/v1/login/otp/verify')
        .send({ challengeId: start.body.challengeId, code })
        .expect(200);
      expect(verify.body).toMatchObject({ status: 'mfa_required' });
      expect(verify.body.token).toBeUndefined();
      const wrong = await edge
        .post('/v1/login/mfa')
        .send({ mfaToken: verify.body.mfaToken, code: '000000' })
        .expect(401);
      expect(wrong.body.error.code).toBe('invalid_credentials');

      // Full sign-in with the code works and carries totp into the regional session.
      const login = await otpLogin(world, school.ownerEmail, schoolOwnerMfa);
      const token = await regionSession(world, login, 'in');
      await api(world, 'in', token, school.tenantId).get('/v1/tenant').expect(200);
      schoolOwner = { token, totpSecret: schoolOwnerMfa.totpSecret! };
    });

    it('does not reveal whether an identifier exists', async () => {
      const r = await request(world.edge.url)
        .post('/v1/login/otp/start')
        .send({ identifier: 'nobody@example.test' })
        .expect(200);
      expect(r.body.challengeId).toMatch(/^in\./);
      const v = await request(world.edge.url)
        .post('/v1/login/otp/verify')
        .send({ challengeId: r.body.challengeId, code: '123456' })
        .expect(401);
      expect(v.body.error.code).toBe('invalid_credentials');
    });
  });

  describe('parent with children in two regions', () => {
    it('invites the same person as a parent in both tenants', async () => {
      const inRes = await api(world, 'in', schoolOwner.token, school.tenantId)
        .post('/v1/members', {
          identifier: PARENT,
          displayName: 'Priya Parent',
          assignments: [{ roleId: school.roleIds.parent, scope: { type: 'linked_children' } }],
        })
        .expect(201);
      await linkGuardian(world.regions.in, school.tenantId, school.child, inRes.body.membershipId);

      const apexOwner = await mfaSession(world, coaching.ownerEmail, 'us');
      const usRes = await api(world, 'us', apexOwner.token, coaching.tenantId)
        .post('/v1/members', {
          identifier: PARENT,
          displayName: 'Priya Parent',
          assignments: [{ roleId: coaching.roleIds.parent, scope: { type: 'linked_children' } }],
        })
        .expect(201);
      await linkGuardian(
        world.regions.us,
        coaching.tenantId,
        coaching.child,
        usRes.body.membershipId,
      );
      expect(world.regions.us.messages.lastTo(PARENT)?.template).toBe('member_invited');
    });

    it('shows both organisations, from both regions, in the switcher', async () => {
      const login = await otpLogin(world, PARENT);
      expect([...login.regions].sort()).toEqual(['in', 'us']);
      const r = await request(world.edge.url)
        .get('/v1/tenants')
        .set('authorization', `Bearer ${login.edgeToken}`)
        .expect(200);
      expect(r.body.unavailableRegions).toEqual([]);
      const tenants = (
        r.body.tenants as Array<{
          tenantId: string;
          region: string;
          apiUrl: string;
          roles: string[];
        }>
      ).map((t) => ({
        tenantId: t.tenantId,
        region: t.region,
        apiUrl: t.apiUrl,
        roles: t.roles,
      }));
      expect(tenants).toHaveLength(2);
      expect(tenants).toEqual(
        expect.arrayContaining([
          {
            tenantId: school.tenantId,
            region: 'in',
            apiUrl: world.regions.in.url,
            roles: ['Parent or Guardian'],
          },
          {
            tenantId: coaching.tenantId,
            region: 'us',
            apiUrl: world.regions.us.url,
            roles: ['Parent or Guardian'],
          },
        ]),
      );
    });

    it('switches into each tenant and sees only their own child', async () => {
      const login = await otpLogin(world, PARENT);
      const inToken = await regionSession(world, login, 'in');
      const usToken = await regionSession(world, login, 'us');
      const inApi = api(world, 'in', inToken, school.tenantId);
      const usApi = api(world, 'us', usToken, coaching.tenantId);

      expect((await inApi.get(`/v1/students/${school.child}`).expect(200)).body.fullName).toBe(
        'Aarav (child)',
      );
      expect((await usApi.get(`/v1/students/${coaching.child}`).expect(200)).body.fullName).toBe(
        'Maya (child)',
      );
      await inApi.get(`/v1/students/${school.classmate}`).expect(403);
      await usApi.get(`/v1/students/${coaching.other}`).expect(403);

      // A region knows nothing about the other region's tenants.
      const cross = await api(world, 'us', usToken, school.tenantId).get('/v1/tenant').expect(404);
      expect(cross.body.error.code).toBe('tenant_not_found');
    });

    it('refuses a replayed assertion', async () => {
      const login = await otpLogin(world, PARENT);
      const a = await request(world.edge.url)
        .post('/v1/assertions')
        .set('authorization', `Bearer ${login.edgeToken}`)
        .send({ region: 'us' })
        .expect(201);
      await request(world.regions.us.url)
        .post('/v1/auth/session')
        .send({ assertion: a.body.assertion })
        .expect(201);
      await request(world.regions.us.url)
        .post('/v1/auth/session')
        .send({ assertion: a.body.assertion })
        .expect(401);
      // An assertion for India does not open a US session.
      const b = await request(world.edge.url)
        .post('/v1/assertions')
        .set('authorization', `Bearer ${login.edgeToken}`)
        .send({ region: 'in' })
        .expect(201);
      await request(world.regions.us.url)
        .post('/v1/auth/session')
        .send({ assertion: b.body.assertion })
        .expect(401);
    });
  });

  describe('Vice Principal who also teaches Maths in 8A', () => {
    let vp: ReturnType<typeof api>;

    beforeAll(async () => {
      await api(world, 'in', schoolOwner.token, school.tenantId)
        .post('/v1/members', {
          identifier: 'vp@greenfield.test',
          displayName: 'Vikram VP',
          assignments: [
            {
              roleId: school.roleIds.vice_principal,
              scope: { type: 'branch', branchId: school.mainBranch },
            },
            {
              roleId: school.roleIds.subject_teacher,
              scope: {
                type: 'subject_in_group',
                groupId: school.section8A,
                subjectId: school.maths,
              },
            },
          ],
        })
        .expect(201);
      const login = await otpLogin(world, 'vp@greenfield.test');
      vp = api(world, 'in', await regionSession(world, login, 'in'), school.tenantId);
    });

    it('holds the union of both roles, each at its own scope', async () => {
      const r = await vp.get('/v1/tenant').expect(200);
      const perms = r.body.permissions as Record<string, string[]>;
      expect(perms['students.view']).toEqual(expect.arrayContaining(['branch']));
      const teacherOnly = getTemplate('subject_teacher')!.permissions.filter(
        (k) => !getTemplate('vice_principal')!.permissions.includes(k),
      );
      expect(teacherOnly.length).toBeGreaterThan(0);
      for (const k of teacherOnly) expect(perms[k]).toEqual(['subject_in_group']);
      expect(perms['members.manage']).toBeUndefined();
    });

    it('sees students in their branch but not in another branch', async () => {
      await vp.get(`/v1/students/${school.classmate}`).expect(200);
      await vp.get(`/v1/groups/${school.section8B}`).expect(200);
      await vp.get(`/v1/students/${school.northStudent}`).expect(403);
      await vp.get(`/v1/groups/${school.northSection}`).expect(403);
      const branches = await vp.get('/v1/branches').expect(200);
      expect(branches.body.map((b: { id: string }) => b.id)).toEqual([school.mainBranch]);
    });

    it('cannot manage members (the Principal can; the VP template cannot)', async () => {
      const r = await vp
        .post('/v1/members', {
          identifier: 'x@greenfield.test',
          displayName: 'X',
          assignments: [{ roleId: school.roleIds.student, scope: { type: 'self' } }],
        })
        .expect(403);
      expect(r.body.error.code).toBe('forbidden');
    });
  });

  describe('Class Representative delegation', () => {
    let classTeacher: ReturnType<typeof api>;
    let repMembershipId: string;
    let delegationId: string;

    beforeAll(async () => {
      const owner = api(world, 'in', schoolOwner.token, school.tenantId);
      await owner
        .post('/v1/members', {
          identifier: 'ct8a@greenfield.test',
          displayName: 'Meera Class Teacher',
          assignments: [
            {
              roleId: school.roleIds.class_teacher,
              scope: { type: 'group', groupId: school.section8A },
            },
          ],
        })
        .expect(201);
      const rep = await owner
        .post('/v1/members', {
          identifier: 'rep8a@greenfield.test',
          displayName: 'Rohan Rep',
          assignments: [
            { roleId: school.roleIds.student, scope: { type: 'self' } },
            {
              roleId: school.roleIds.class_representative,
              scope: { type: 'group', groupId: school.section8A },
            },
          ],
        })
        .expect(201);
      repMembershipId = rep.body.membershipId;
      classTeacher = api(
        world,
        'in',
        await regionSession(world, await otpLogin(world, 'ct8a@greenfield.test'), 'in'),
        school.tenantId,
      );
    });

    it('lets the Class Teacher grant attendance marking to the rep, and the rep then holds it', async () => {
      const g = await classTeacher
        .post(`/v1/groups/${school.section8A}/delegations`, {
          granteeMembershipId: repMembershipId,
          permission: 'attendance.mark',
        })
        .expect(201);
      delegationId = g.body.id;
      const list = await classTeacher.get(`/v1/groups/${school.section8A}/delegations`).expect(200);
      expect(list.body.map((d: { id: string }) => d.id)).toEqual([delegationId]);

      const rep = api(
        world,
        'in',
        await regionSession(world, await otpLogin(world, 'rep8a@greenfield.test'), 'in'),
        school.tenantId,
      );
      const perms = (await rep.get('/v1/tenant').expect(200)).body.permissions;
      expect(perms['attendance.mark']).toEqual(['group']);
      expect(perms['notices.post']).toEqual(['group']);
    });

    it('refuses grants beyond the teacher’s own section or of non-delegable permissions', async () => {
      await classTeacher
        .post(`/v1/groups/${school.section8B}/delegations`, {
          granteeMembershipId: repMembershipId,
          permission: 'attendance.mark',
        })
        .expect(403);
      const nd = await classTeacher
        .post(`/v1/groups/${school.section8A}/delegations`, {
          granteeMembershipId: repMembershipId,
          permission: 'students.manage',
        })
        .expect(400);
      expect(nd.body.error.code).toBe('not_delegable');
      const dup = await classTeacher
        .post(`/v1/groups/${school.section8A}/delegations`, {
          granteeMembershipId: repMembershipId,
          permission: 'attendance.mark',
        })
        .expect(409);
      expect(dup.body.error.code).toBe('already_granted');
    });

    it('revokes, and both events are in an intact audit chain', async () => {
      await classTeacher.delete(`/v1/delegations/${delegationId}`).expect(204);
      await classTeacher.delete(`/v1/delegations/${delegationId}`).expect(404);
      const rep = api(
        world,
        'in',
        await regionSession(world, await otpLogin(world, 'rep8a@greenfield.test'), 'in'),
        school.tenantId,
      );
      expect(
        (await rep.get('/v1/tenant').expect(200)).body.permissions['attendance.mark'],
      ).toBeUndefined();

      const owner = api(world, 'in', schoolOwner.token, school.tenantId);
      const log = (await owner.get('/v1/audit-log?limit=200').expect(200)).body as Array<{
        action: string;
        target_id: string;
        metadata: Record<string, unknown>;
        actor_membership_id: string | null;
      }>;
      const events = log.filter((e) => e.target_id === delegationId).map((e) => e.action);
      expect(events).toEqual(['delegation.revoked', 'delegation.granted']);
      const granted = log.find((e) => e.action === 'delegation.granted')!;
      expect(granted.metadata).toMatchObject({
        permission: 'attendance.mark',
        groupId: school.section8A,
        granteeMembershipId: repMembershipId,
      });
      expect(granted.actor_membership_id).not.toBeNull();
      expect(log.at(-1)!.action).toBe('tenant.provisioned');
      expect((await owner.get('/v1/audit-log/verify').expect(200)).body).toEqual({
        intact: true,
        brokenAtSeq: null,
      });
    });

    it('cannot be read by the Class Teacher (audit.view is not theirs)', async () => {
      await classTeacher.get('/v1/audit-log').expect(403);
    });
  });

  describe('escalation and lockout guards', () => {
    let principal: ReturnType<typeof api>;

    beforeAll(async () => {
      await api(world, 'in', schoolOwner.token, school.tenantId)
        .post('/v1/members', {
          identifier: 'principal@greenfield.test',
          displayName: 'Pooja Principal',
          assignments: [
            {
              roleId: school.roleIds.principal,
              scope: { type: 'branch', branchId: school.mainBranch },
            },
          ],
        })
        .expect(201);
      // The Principal template requires two-step verification.
      principal = api(
        world,
        'in',
        (await mfaSession(world, 'principal@greenfield.test', 'in')).token,
        school.tenantId,
      );
    });

    it('lets a branch Principal give roles in their branch only', async () => {
      await principal
        .post('/v1/members', {
          identifier: 'teacher@greenfield.test',
          displayName: 'Tara Teacher',
          assignments: [
            {
              roleId: school.roleIds.class_teacher,
              scope: { type: 'group', groupId: school.section8B },
            },
          ],
        })
        .expect(201);
      const other = await principal
        .post('/v1/members', {
          identifier: 'north@greenfield.test',
          displayName: 'Nikhil',
          assignments: [
            {
              roleId: school.roleIds.class_teacher,
              scope: { type: 'group', groupId: school.northSection },
            },
          ],
        })
        .expect(403);
      expect(other.body.error.code).toBe('forbidden');
      await principal
        .post('/v1/members', {
          identifier: 'coowner@greenfield.test',
          displayName: 'Co',
          assignments: [{ roleId: school.roleIds.org_owner, scope: { type: 'tenant' } }],
        })
        .expect(403);
    });

    it('refuses to give sensitive permissions the giver does not hold', async () => {
      const principalPerms = getTemplate('principal')!.permissions;
      const sensitive = PERMISSIONS.find(
        (p) => p.sensitive && p.scopes.includes('branch') && !principalPerms.includes(p.key),
      )!;
      const owner = api(world, 'in', schoolOwner.token, school.tenantId);
      const role = await owner
        .post('/v1/roles', {
          name: 'Branch finance',
          permissions: [sensitive.key],
          allowedScopes: ['branch'],
          defaultScope: 'branch',
        })
        .expect(201);
      const r = await principal
        .post('/v1/members', {
          identifier: 'fin@greenfield.test',
          displayName: 'Farhan',
          assignments: [
            { roleId: role.body.id, scope: { type: 'branch', branchId: school.mainBranch } },
          ],
        })
        .expect(403);
      expect(r.body.error).toMatchObject({
        code: 'escalation',
        details: { permissions: [sensitive.key] },
      });
      // Nothing was created by the refused invite.
      const members = (await owner.get('/v1/members').expect(200)).body as Array<{ email: string }>;
      expect(members.map((m) => m.email)).not.toContain('fin@greenfield.test');
    });

    it('refuses to remove the last Org Owner', async () => {
      const owner = api(world, 'in', schoolOwner.token, school.tenantId);
      const members = (await owner.get('/v1/members').expect(200)).body as Array<{
        id: string;
        email: string;
        assignments: Array<{ id: string; roleName: string }>;
      }>;
      const me = members.find((m) => m.email === school.ownerEmail)!;
      const ownerAssignment = me.assignments.find(
        (a) => a.roleName === 'Org Owner' || a.roleName.includes('Owner'),
      )!;
      const r = await owner
        .delete(`/v1/members/${me.id}/assignments/${ownerAssignment.id}`)
        .expect(409);
      expect(r.body.error.code).toBe('would_lock_out');

      const disable = await owner
        .patch(`/v1/roles/${school.roleIds.org_owner}`, { enabled: false })
        .expect(409);
      expect(disable.body.error.code).toBe('would_lock_out');
    });
  });
});

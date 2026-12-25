import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PRIVILEGED_PLATFORM_PERMISSIONS } from '@edusaas/permissions';
import { ImpersonationService } from '../../../apps/control-plane/src/impersonation/impersonation.service';
import { currentTotp } from '../../../apps/api/src/identity/totp';
import { AUTH_DB, type RegionDb } from '../../../apps/api/src/infra/database';
import {
  api,
  cookieFrom,
  createStaff,
  mfaSession,
  type SchoolFixture,
  seedSchool,
  staffApi,
  staffLogin,
  type StaffFixture,
  startWorld,
  type World,
} from '../src/harness';

type Console = ReturnType<typeof staffApi>;

/**
 * Phase 2 exit criteria (IMPLEMENTATION_PLAN §Phase 2), end to end over HTTP:
 *   - a Support Agent cannot impersonate without approval
 *   - the impersonation session ends at the time limit
 *   - the tenant admin sees the session in their audit log
 *   - a Developer is blocked from tenant PII without break-glass
 * plus mandatory staff MFA, the escalation and lockout rules, tenants and flags.
 */
describe('Phase 2: Admin console and platform access', () => {
  let world: World;
  let school: SchoolFixture;
  let owner: { token: string; totpSecret: string };
  const staff = {} as Record<
    'superAdmin' | 'platformAdmin' | 'lead' | 'agent' | 'developer' | 'sre' | 'sales',
    { fixture: StaffFixture; console: Console }
  >;
  let demoTenantId: string;

  beforeAll(async () => {
    world = await startWorld();
    school = await seedSchool(world.regions.in, 'greenfield', 'owner@greenfield.test');
    owner = await mfaSession(world, school.ownerEmail, 'in');
    const make = async (key: keyof typeof staff, email: string, roles: string[]) => {
      const fixture = await createStaff(world, email, roles);
      staff[key] = { fixture, console: await staffLogin(world, fixture) };
    };
    await make('superAdmin', 'root@edusaas.test', ['super_admin']);
    await make('platformAdmin', 'padmin@edusaas.test', ['platform_admin']);
    await make('lead', 'lead@edusaas.test', ['support_lead']);
    await make('agent', 'agent@edusaas.test', ['support_agent']);
    await make('developer', 'dev@edusaas.test', ['developer']);
    await make('sre', 'sre@edusaas.test', ['sre']);
    await make('sales', 'sales@edusaas.test', ['sales_onboarding']);
  });
  afterAll(async () => world?.close());

  describe('staff accounts', () => {
    it('refuses wrong passwords and codes without saying which part was wrong', async () => {
      const base = request(world.control.url);
      const bad = await base
        .post('/v1/auth/login/password')
        .send({ email: 'agent@edusaas.test', password: 'wrong-password' })
        .expect(401);
      expect(bad.body.error.code).toBe('invalid_credentials');
      await base
        .post('/v1/auth/login/password')
        .send({ email: 'nobody@edusaas.test', password: 'wrong-password' })
        .expect(401);
      const first = await base
        .post('/v1/auth/login/password')
        .send({ email: staff.agent.fixture.email, password: staff.agent.fixture.password })
        .expect(200);
      expect(first.body).toMatchObject({ status: 'mfa_required', methods: ['totp'] });
      await base
        .post('/v1/auth/login/mfa')
        .send({ mfaToken: first.body.mfaToken, code: '000000' })
        .expect(401);
    });

    it('invites a person, who must set up two-step verification before anything else', async () => {
      const inv = await staff.superAdmin.console
        .post('/v1/staff/invite', {
          email: 'new.agent@edusaas.test',
          displayName: 'New Agent',
          roleIds: [await roleId('support_agent')],
        })
        .expect(201);
      const token = new URLSearchParams(new URL(inv.body.inviteUrl).hash.slice(1)).get('token')!;
      const base = request(world.control.url);
      const info = await base.post('/v1/auth/invite/inspect').send({ token }).expect(200);
      expect(info.body).toMatchObject({
        email: 'new.agent@edusaas.test',
        displayName: 'New Agent',
      });
      await base.post('/v1/auth/invite/accept').send({ token, password: 'short' }).expect(400);
      const accepted = await base
        .post('/v1/auth/invite/accept')
        .send({ token, password: 'A-long-enough-passphrase-42' })
        .expect(200);
      expect(accepted.body.status).toBe('enrollment_required');
      const c = staffApi(world, cookieFrom(accepted));

      const blocked = await c.get('/v1/tenants').expect(403);
      expect(blocked.body.error.code).toBe('mfa_enrollment_required');
      expect((await c.get('/v1/auth/me').expect(200)).body.status).toBe('invited');

      const setup = await c.post('/v1/auth/mfa/totp/setup').expect(200);
      await c
        .post('/v1/auth/mfa/totp/confirm', { code: currentTotp(setup.body.secret) })
        .expect(204);
      await c.get('/v1/tenants').expect(200);
      const me = await c.get('/v1/auth/me').expect(200);
      expect(me.body).toMatchObject({
        status: 'active',
        mfa: { satisfiedThisSession: true, methods: ['totp'] },
      });
      const codes = await c.post('/v1/auth/mfa/recovery-codes').expect(201);
      expect(codes.body.codes).toHaveLength(10);

      // The invitation works once.
      await base.post('/v1/auth/invite/inspect').send({ token }).expect(410);
    });

    it('applies the escalation rule: you give and take only powers you hold', async () => {
      const pa = staff.platformAdmin.console;
      const tryInvite = (template: string, email: string) =>
        roleId(template).then((id) =>
          pa.post('/v1/staff/invite', { email, displayName: email, roleIds: [id] }),
        );
      const lead = await tryInvite('support_lead', 'x.lead@edusaas.test');
      expect(lead.status).toBe(403);
      expect(lead.body.error.code).toBe('escalation');
      expect(lead.body.error.details.missing).toContain('platform.impersonation.approve');
      expect((await tryInvite('support_agent', 'x.agent@edusaas.test')).status).toBe(201);

      // Platform Admins do not build roles.
      await pa
        .post('/v1/roles', { name: 'Helpers', permissions: ['platform.tenants.view'] })
        .expect(403);
      // Nobody can take away a Super Admin's powers without holding them.
      await pa.post(`/v1/staff/${staff.superAdmin.fixture.id}/roles`, { roleIds: [] }).expect(403);
    });

    it('keeps at least one active Super Admin and never lets you demote or disable yourself', async () => {
      const sa = staff.superAdmin.console;
      await sa.post(`/v1/staff/${staff.superAdmin.fixture.id}/disable`).expect(409);
      await sa.post(`/v1/staff/${staff.superAdmin.fixture.id}/roles`, { roleIds: [] }).expect(409);

      // A custom role with every privileged permission, held by someone who is not a Super Admin.
      const deputy = await sa
        .post('/v1/roles', {
          name: 'Deputy',
          description: 'Holds every privileged power',
          permissions: [...PRIVILEGED_PLATFORM_PERMISSIONS, 'platform.staff.view'],
        })
        .expect(201);
      const holder = await createStaff(world, 'deputy@edusaas.test', []);
      await sa.post(`/v1/staff/${holder.id}/roles`, { roleIds: [deputy.body.id] }).expect(200);
      const d = await staffLogin(world, holder);
      const last = await d.post(`/v1/staff/${staff.superAdmin.fixture.id}/disable`).expect(409);
      expect(last.body.error.code).toBe('last_super_admin');

      // System roles are fixed.
      await sa.patch(`/v1/roles/${await roleId('super_admin')}`, { enabled: false }).expect(409);
    });

    it('ends every session of a disabled staff member at once', async () => {
      const temp = await createStaff(world, 'temp@edusaas.test', ['support_agent']);
      const c = await staffLogin(world, temp);
      await c.get('/v1/tenants').expect(200);
      await staff.superAdmin.console.post(`/v1/staff/${temp.id}/disable`).expect(200);
      await c.get('/v1/tenants').expect(401);
    });
  });

  describe('tenants', () => {
    it('lets support search and view tenants without personal data', async () => {
      const list = await staff.agent.console.get('/v1/tenants?q=green').expect(200);
      expect(list.body.tenants).toEqual([
        expect.objectContaining({
          id: school.tenantId,
          subdomain: 'greenfield',
          region: 'in',
          orgType: 'school',
          status: 'active',
        }),
      ]);
      const detail = await staff.agent.console.get(`/v1/tenants/${school.tenantId}`).expect(200);
      expect(detail.body).toMatchObject({
        name: 'greenfield School',
        counts: { students: 3, members: 1 },
      });
      expect(JSON.stringify(detail.body)).not.toContain(school.ownerEmail);
    });

    it('lets Sales create demo tenants only', async () => {
      const body = {
        region: 'in',
        name: 'Demo Academy',
        subdomain: 'demo-academy',
        orgType: 'school',
        country: 'IN',
        timezone: 'Asia/Kolkata',
        currency: 'INR',
        owner: { identifier: 'demo.owner@example.test', displayName: 'Demo Owner' },
      };
      await staff.sales.console.post('/v1/tenants', body).expect(403);
      const demo = await staff.sales.console
        .post('/v1/tenants', { ...body, isDemo: true })
        .expect(201);
      demoTenantId = demo.body.id;
      const list = await staff.sales.console.get('/v1/tenants?demo=true').expect(200);
      expect(list.body.tenants.map((t: { id: string }) => t.id)).toEqual([demoTenantId]);
    });

    it('suspends and reactivates, in the region and the directory', async () => {
      const t = staff.platformAdmin.console;
      await staff.agent.console
        .post(`/v1/tenants/${demoTenantId}/suspend`, { reason: 'Unpaid' })
        .expect(403);
      const s = await t
        .post(`/v1/tenants/${demoTenantId}/suspend`, { reason: 'Trial abuse' })
        .expect(200);
      expect(s.body).toMatchObject({ status: 'suspended', subscriptionState: 'suspended' });
      await t.post(`/v1/tenants/${demoTenantId}/suspend`, { reason: 'Again' }).expect(409);
      const r = await t
        .post(`/v1/tenants/${demoTenantId}/reactivate`, { reason: 'Resolved' })
        .expect(200);
      expect(r.body.status).toBe('active');
      expect(r.body.subscriptionState).not.toBe('suspended');
    });
  });

  describe('feature flags', () => {
    it('evaluates per tenant and reaches the region', async () => {
      const dev = staff.developer.console;
      await staff.agent.console.post('/v1/flags', { key: 'new_timetable' }).expect(403);
      // Developers manage flags outside production (this world runs as APP_ENV=local).
      await dev
        .post('/v1/flags', { key: 'new_timetable', description: 'Timetable v2' })
        .expect(201);
      await dev
        .post('/v1/flags/new_timetable/rules', {
          kind: 'tenant',
          value: school.tenantId,
          enabled: true,
        })
        .expect(201);
      await dev
        .post('/v1/flags/new_timetable/rules', {
          kind: 'org_type',
          value: 'school',
          enabled: false,
        })
        .expect(201);

      const preview = await dev.get(`/v1/flags/evaluate/${demoTenantId}`).expect(200);
      expect(preview.body.new_timetable).toBe(false);
      // The region asks the control plane (and caches for 30 seconds).
      const t = await api(world, 'in', owner.token, school.tenantId).get('/v1/tenant').expect(200);
      expect(t.body.features).toMatchObject({ new_timetable: true });
      expect(t.body.impersonation).toBeNull();
    });
  });

  describe('impersonation', () => {
    let requestId: string;
    let session: string;

    const requestBody = () => ({
      tenantId: school.tenantId,
      identifier: school.ownerEmail,
      ticketRef: 'SUP-1042',
      reason: 'Owner cannot see the timetable screen',
      durationMinutes: 15,
    });

    it('does not let a Support Agent impersonate without approval', async () => {
      const agent = staff.agent.console;
      const r = await agent.post('/v1/impersonations', requestBody()).expect(201);
      requestId = r.body.id;
      const early = await agent.post(`/v1/impersonations/${requestId}/start`).expect(409);
      expect(early.body.error.code).toBe('not_approved');
      await agent.post(`/v1/impersonations/${requestId}/approve`).expect(403);

      // A Support Lead cannot approve their own request either.
      const own = await staff.lead.console.post('/v1/impersonations', requestBody()).expect(201);
      await staff.lead.console.post(`/v1/impersonations/${own.body.id}/approve`).expect(403);

      // Unknown users are refused up front.
      await agent
        .post('/v1/impersonations', { ...requestBody(), identifier: 'nobody@example.test' })
        .expect(404);
    });

    it('starts after a Support Lead approves, in one tenant, with a banner and no account settings', async () => {
      await staff.lead.console
        .post(`/v1/impersonations/${requestId}/approve`, { note: 'OK, 15 minutes' })
        .expect(200);
      // Only the requester starts it.
      await staff.lead.console.post(`/v1/impersonations/${requestId}/start`).expect(403);
      const started = await staff.agent.console
        .post(`/v1/impersonations/${requestId}/start`)
        .expect(200);
      const fragment = new URLSearchParams(new URL(started.body.url).hash.slice(1));
      expect(fragment.get('region')).toBe('in');
      expect(fragment.get('api')).toBe(world.regions.in.url);
      const assertion = fragment.get('assertion')!;

      const region = request(world.regions.in.url);
      const ex = await region.post('/v1/auth/impersonation').send({ assertion }).expect(201);
      expect(ex.body.tenantId).toBe(school.tenantId);
      session = ex.body.token;
      // One use only.
      await region.post('/v1/auth/impersonation').send({ assertion }).expect(401);

      const as = api(world, 'in', session, school.tenantId);
      const t = await as.get('/v1/tenant').expect(200);
      expect(t.body.impersonation).toMatchObject({ staffName: 'agent', ticketRef: 'SUP-1042' });
      expect(new Date(t.body.impersonation.endsAt).getTime()).toBe(
        new Date(started.body.endsAt).getTime(),
      );

      const settings = await as
        .post('/v1/me/password', { newPassword: 'Another-passphrase-99' })
        .expect(403);
      expect(settings.body.error.code).toBe('not_during_impersonation');
      await as.post('/v1/me/mfa/totp/setup').expect(403);
      // Bound to the one tenant.
      await as.as(demoTenantId).get('/v1/tenant').expect(404);

      // The region's session ends exactly at the time limit.
      const row = await authDb()
        .selectFrom('identity.session')
        .select(['expires_at', 'impersonation_id'])
        .where('impersonation_id', '=', requestId)
        .executeTakeFirstOrThrow();
      expect(row.expires_at.getTime()).toBe(new Date(started.body.endsAt).getTime());
    });

    it('ends at the time limit', async () => {
      // Time passes: the console's sweep closes it in the region.
      await world.control.db.owner
        .updateTable('platform.impersonation')
        .set({ ends_at: new Date(Date.now() - 1000) })
        .where('id', '=', requestId)
        .execute();
      expect(await world.control.app.get(ImpersonationService).sweep()).toBe(1);
      await api(world, 'in', session, school.tenantId).get('/v1/tenant').expect(401);
      const list = await staff.agent.console.get('/v1/impersonations').expect(200);
      expect(list.body.find((i: { id: string }) => i.id === requestId)).toMatchObject({
        status: 'expired',
        endReason: 'time_limit',
      });
      await staff.agent.console.post(`/v1/impersonations/${requestId}/start`).expect(409);
    });

    it('also ends hard in the region, even if the console never says so', async () => {
      const r = await staff.agent.console.post('/v1/impersonations', requestBody()).expect(201);
      await staff.lead.console.post(`/v1/impersonations/${r.body.id}/approve`).expect(200);
      const started = await staff.agent.console
        .post(`/v1/impersonations/${r.body.id}/start`)
        .expect(200);
      const assertion = new URLSearchParams(new URL(started.body.url).hash.slice(1)).get(
        'assertion',
      )!;
      const ex = await request(world.regions.in.url)
        .post('/v1/auth/impersonation')
        .send({ assertion })
        .expect(201);
      await api(world, 'in', ex.body.token, school.tenantId).get('/v1/tenant').expect(200);
      await authDb()
        .updateTable('identity.session')
        .set({ expires_at: new Date(Date.now() - 1000) })
        .where('impersonation_id', '=', r.body.id)
        .execute();
      await api(world, 'in', ex.body.token, school.tenantId).get('/v1/tenant').expect(401);
      await staff.lead.console.post(`/v1/impersonations/${r.body.id}/end`).expect(200);
    });

    it('ends when the staff member signs out of the tenant app, and tells the console', async () => {
      const r = await staff.agent.console.post('/v1/impersonations', requestBody()).expect(201);
      await staff.lead.console.post(`/v1/impersonations/${r.body.id}/approve`).expect(200);
      const started = await staff.agent.console
        .post(`/v1/impersonations/${r.body.id}/start`)
        .expect(200);
      const assertion = new URLSearchParams(new URL(started.body.url).hash.slice(1)).get(
        'assertion',
      )!;
      const ex = await request(world.regions.in.url)
        .post('/v1/auth/impersonation')
        .send({ assertion })
        .expect(201);
      await api(world, 'in', ex.body.token).post('/v1/auth/logout').expect(204);
      const list = await staff.agent.console.get('/v1/impersonations?status=ended').expect(200);
      expect(list.body.map((i: { id: string }) => i.id)).toContain(r.body.id);
    });

    it('shows every session in the tenant admin’s audit log', async () => {
      const log = await api(world, 'in', owner.token, school.tenantId)
        .get('/v1/audit-log?limit=200')
        .expect(200);
      const entries = log.body as Array<{
        action: string;
        actor_type: string;
        metadata: Record<string, unknown>;
      }>;
      const started = entries.filter((e) => e.action === 'impersonation.started');
      const ended = entries.filter((e) => e.action === 'impersonation.ended');
      expect(started).toHaveLength(3);
      expect(ended.length).toBeGreaterThanOrEqual(2);
      expect(started.find((e) => e.metadata.impersonationId === requestId)?.metadata).toMatchObject(
        {
          staffName: 'agent',
          ticketRef: 'SUP-1042',
          reason: 'Owner cannot see the timetable screen',
        },
      );
      expect(ended.find((e) => e.metadata.impersonationId === requestId)).toBeTruthy();
      const verify = await api(world, 'in', owner.token, school.tenantId)
        .get('/v1/audit-log/verify')
        .expect(200);
      expect(verify.body.intact).toBe(true);
    });
  });

  describe('break-glass', () => {
    it('blocks a Developer from tenant personal data until someone else approves a grant', async () => {
      const dev = staff.developer.console;
      const blocked = await dev.get(`/v1/tenants/${school.tenantId}/members`).expect(403);
      expect(blocked.body.error.code).toBe('breakglass_required');

      const g = await dev
        .post('/v1/breakglass', {
          tenantId: school.tenantId,
          ticketRef: 'INC-77',
          reason: 'Data fix for a broken enrolment',
          durationMinutes: 30,
        })
        .expect(201);
      await dev.post(`/v1/breakglass/${g.body.id}/approve`).expect(403);
      await dev.get(`/v1/tenants/${school.tenantId}/members`).expect(403);

      await staff.sre.console.post(`/v1/breakglass/${g.body.id}/approve`).expect(200);
      const members = await dev.get(`/v1/tenants/${school.tenantId}/members`).expect(200);
      expect(members.body.members).toEqual([expect.objectContaining({ email: school.ownerEmail })]);
      // A grant is personal and for one tenant.
      await staff.sre.console.get(`/v1/tenants/${school.tenantId}/members`).expect(403);
      await dev.get(`/v1/tenants/${demoTenantId}/members`).expect(403);

      await staff.sre.console.post(`/v1/breakglass/${g.body.id}/revoke`).expect(200);
      await dev.get(`/v1/tenants/${school.tenantId}/members`).expect(403);
    });

    it('expires on its own', async () => {
      const dev = staff.developer.console;
      const g = await dev
        .post('/v1/breakglass', {
          tenantId: school.tenantId,
          ticketRef: 'INC-78',
          reason: 'Second look at the enrolment',
          durationMinutes: 15,
        })
        .expect(201);
      await staff.superAdmin.console.post(`/v1/breakglass/${g.body.id}/approve`).expect(200);
      await dev.get(`/v1/tenants/${school.tenantId}/members`).expect(200);
      await world.control.db.owner
        .updateTable('platform.break_glass')
        .set({ expires_at: new Date(Date.now() - 1000) })
        .where('id', '=', g.body.id)
        .execute();
      await dev.get(`/v1/tenants/${school.tenantId}/members`).expect(403);
    });
  });

  describe('platform audit log', () => {
    it('records console actions in one verified chain, readable by auditors only', async () => {
      await staff.agent.console.get('/v1/audit').expect(403);
      const log = await staff.superAdmin.console
        .get(`/v1/audit?tenantId=${school.tenantId}`)
        .expect(200);
      const actions = (log.body.entries as Array<{ action: string }>).map((e) => e.action);
      for (const a of [
        'impersonation.requested',
        'impersonation.approved',
        'impersonation.started',
        'impersonation.expired',
        'breakglass.approved',
        'tenant.pii_viewed',
        'flag.rule_set',
      ])
        expect(actions).toContain(a);
      const verify = await staff.superAdmin.console.get('/v1/audit/verify').expect(200);
      expect(verify.body).toEqual({ intact: true, firstBrokenSeq: null });
    });
  });

  /** identity.* has forced RLS for its service role: read and write it the way the region does. */
  const authDb = () => world.regions.in.app.get<RegionDb>(AUTH_DB);

  async function roleId(template: string): Promise<string> {
    const roles = await staff.superAdmin.console.get('/v1/roles').expect(200);
    const r = (roles.body as Array<{ id: string; templateKey: string | null }>).find(
      (x) => x.templateKey === template,
    );
    if (!r) throw new Error(`No role ${template}`);
    return r.id;
  }
});

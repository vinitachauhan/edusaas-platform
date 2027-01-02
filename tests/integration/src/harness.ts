import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { type INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { expect } from 'vitest';
import { type DatabaseKind, migrate } from '@edusaas/db';
import {
  encryptSecret,
  generateAssertionKeyPair,
  hashPassword,
  newTotpSecret,
} from '@edusaas/identity';
import { createTestDatabase, type TestDatabase } from '@edusaas/testing';
// The apps are started from source, in process, exactly as their main.ts wires them.
import { AppModule as ApiModule } from '../../../apps/api/src/app.module';
import { apiEnvSchema } from '../../../apps/api/src/env';
import { currentTotp, totpAt } from '../../../apps/api/src/identity/totp';
import { LogMessageSender } from '../../../apps/api/src/infra/message-sender';
import {
  ProvisioningService,
  type ProvisionTenantInput,
} from '../../../apps/api/src/provisioning/provisioning.service';
import { TenantDb, type TenantTrx } from '../../../apps/api/src/tenancy/tenant-db.service';
import { AppModule as EdgeModule } from '../../../apps/auth-edge/src/app.module';
import { authEdgeEnvSchema } from '../../../apps/auth-edge/src/env';
import {
  AppModule as ControlModule,
  type ControlOverrides,
} from '../../../apps/control-plane/src/app.module';
import { BillingClockService } from '../../../apps/control-plane/src/billing/clock.service';
import { type FxProvider, LogBillingSender } from '../../../apps/control-plane/src/billing/infra';
import { controlEnvSchema } from '../../../apps/control-plane/src/env';
import { SupportClockService } from '../../../apps/control-plane/src/support/clock.service';
import { LogSupportSender } from '../../../apps/control-plane/src/support/infra';
import { DataJobsService } from '../../../apps/api/src/data/data-jobs.service';
import { NotificationsService } from '../../../apps/api/src/notifications/notifications.service';
import { configureControlApp } from '../../../apps/control-plane/src/setup';

export type Region = 'in' | 'us';

/** TEST_LOG=1 shows the apps' errors and warnings (they are silent by default). */
const appLogger = process.env.TEST_LOG ? (['error', 'warn'] as const) : false;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const migrated = (kind: DatabaseKind) => async (db: Parameters<typeof migrate<any>>[0]) => {
  const { error } = await migrate(db, kind, 'latest');
  if (error) throw error;
};

export { ApiModule };

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as { port: number };
      srv.close(() => resolve(port));
    });
  });
}

export interface RegionHandle {
  region: Region;
  app: INestApplication;
  url: string;
  messages: LogMessageSender;
  db: TestDatabase;
  /** Data jobs (exports, deletion): run in process, since tests have no Redis. */
  jobs: DataJobsService;
  /** Attendance alerts: sent in process after commit; `idle()` waits for them. */
  notifications: NotificationsService;
  provision(input: ProvisionTenantInput): ReturnType<ProvisioningService['provision']>;
  /** Fixture writes as the system actor inside one tenant (RLS still applies). */
  asSystem<T>(tenantId: string, fn: (trx: TenantTrx) => Promise<T>): Promise<T>;
}

/** Billing time: real time plus an offset tests move forward (trials, renewals, dunning). */
export class TestClock {
  offsetMs = 0;
  now(): Date {
    return new Date(Date.now() + this.offsetMs);
  }
  advanceDays(days: number): Date {
    this.offsetMs += days * 86_400_000;
    return this.now();
  }
  /** Moves "now" to an exact instant (it keeps running from there). */
  set(at: Date | string): Date {
    this.offsetMs = new Date(at).getTime() - Date.now();
    return this.now();
  }
  advanceMinutes(minutes: number): Date {
    this.offsetMs += minutes * 60_000;
    return this.now();
  }
}

/** Fixed reference rates (no network in tests). */
export class FakeFx implements FxProvider {
  readonly source = 'frankfurter' as const;
  rates: Record<string, string> = { INR: '83.25000000' };
  async latest(quotes: string[]) {
    return {
      date: new Date().toISOString().slice(0, 10),
      rates: Object.fromEntries(
        quotes.filter((q) => this.rates[q]).map((q) => [q, this.rates[q]!]),
      ),
    };
  }
}

export interface BillingHandle {
  clock: TestClock;
  fx: FakeFx;
  messages: LogBillingSender;
  /** Runs the billing clock at the test clock's time. */
  tick(opts?: { daily?: boolean }): ReturnType<BillingClockService['tick']>;
}

export interface SupportHandle {
  /** What support would have emailed or sent on WhatsApp. */
  messages: LogSupportSender;
  /** Runs the support clock (breaches, auto-close, issue sync, deletions) at the test clock's time. */
  tick(opts?: { syncIssues?: boolean }): ReturnType<SupportClockService['tick']>;
}

export interface World {
  edge: { app: INestApplication; url: string };
  support: SupportHandle;
  control: { app: INestApplication; url: string; db: TestDatabase; mfaKey: string };
  billing: BillingHandle;
  regions: Record<Region, RegionHandle>;
  /** TXT records the regional APIs see, by name (custom-domain verification). */
  dns: Map<string, string[]>;
  /** Dedicated databases of the India region, by key (startWorld({ dedicated })). */
  dedicated: Record<string, TestDatabase>;
  apiEnv: Record<Region, ReturnType<typeof apiEnvSchema.parse>>;
  close(): Promise<void>;
}

/**
 * Three databases (global control plane, India, US), the auth edge and both
 * regional APIs, each on its own localhost port, talking over real HTTP.
 */
export async function startWorld(
  opts: {
    gateways?: ControlOverrides['gateways'];
    /** Phase 4: a fake issue tracker, extra control-plane settings (webhook secrets). */
    tracker?: ControlOverrides['tracker'];
    controlEnv?: Record<string, string>;
    /** Phase 13: Enterprise dedicated databases for the India region, by key (ADR 0015 section 2). */
    dedicated?: string[];
    /** Extra settings for both regional APIs (they override the test defaults). */
    regionEnv?: Record<string, string>;
  } = {},
): Promise<World> {
  const [globalDb, inDb, usDb, ...dedicatedDbs] = await Promise.all([
    createTestDatabase({ label: 'global', prepare: migrated('global') }),
    createTestDatabase({ label: 'in', prepare: migrated('region') }),
    createTestDatabase({ label: 'us', prepare: migrated('region') }),
    ...(opts.dedicated ?? []).map((key) =>
      createTestDatabase({ label: `ded_${key}`, prepare: migrated('region') }),
    ),
  ]);
  const dedicated = Object.fromEntries(
    (opts.dedicated ?? []).map((key, i) => [key, dedicatedDbs[i]!]),
  );
  const keys = await generateAssertionKeyPair();
  const controlKeys = await generateAssertionKeyPair();
  const controlToken = randomBytes(32).toString('hex');
  const staffMfaKey = randomBytes(32).toString('base64');
  const secrets = {
    INTERNAL_SERVICE_TOKEN: randomBytes(32).toString('hex'),
    IDENTIFIER_PEPPER: randomBytes(32).toString('hex'),
  };
  const [edgePort, inPort, usPort, controlPort] = await Promise.all([
    freePort(),
    freePort(),
    freePort(),
    freePort(),
  ]);
  const url = (p: number) => `http://127.0.0.1:${p}`;

  const edgeEnv = authEdgeEnvSchema.parse({
    APP_ENV: 'local',
    GLOBAL_DATABASE_URL: globalDb.url('edusaas_edge'),
    EDGE_ASSERTION_PRIVATE_KEY: keys.privateKeyPem,
    REGION_API_URLS: `in=${url(inPort)},us=${url(usPort)}`,
    ...secrets,
  });
  const edgeApp = (
    await Test.createTestingModule({ imports: [EdgeModule.register(edgeEnv)] }).compile()
  ).createNestApplication({ logger: appLogger ? [...appLogger] : false });
  await edgeApp.listen(edgePort, '127.0.0.1');

  // DNS for custom-domain checks: tests publish TXT records here (ADR 0015 section 3).
  const dns = new Map<string, string[]>();
  const txtLookup = async (name: string) => {
    const v = dns.get(name.toLowerCase());
    if (!v) throw Object.assign(new Error(`queryTxt ENOTFOUND ${name}`), { code: 'ENOTFOUND' });
    return v.map((x) => [x]);
  };
  const apiEnv = {} as World['apiEnv'];
  const regions = {} as Record<Region, RegionHandle>;
  for (const [region, db, port] of [
    ['in', inDb, inPort],
    ['us', usDb, usPort],
  ] as const) {
    const env = apiEnvSchema.parse({
      APP_ENV: 'local',
      REGION: region,
      STORAGE_LOCAL_DIR: await mkdtemp(path.join(tmpdir(), `edusaas-test-${region}-`)),
      STORAGE_PUBLIC_URL: url(port),
      // Tests run jobs as they are queued (and sweep themselves).
      DATA_JOB_SWEEP_SECONDS: '0',
      NOTIFY_SWEEP_SECONDS: '0',
      FEES_TICK_SECONDS: '0',
      LIVE_TICK_SECONDS: '0',
      TRANSPORT_TICK_SECONDS: '0',
      CANTEEN_TICK_SECONDS: '0',
      // Low, so the per-key limit is reached quickly in tests (ADR 0015 section 1).
      API_KEY_RATE_PER_MINUTE: '40',
      ...opts.regionEnv,
      DATABASE_URL: db.url('edusaas_app'),
      DATABASE_AUTH_URL: db.url('edusaas_auth'),
      ...(region === 'in' && opts.dedicated?.length
        ? {
            DEDICATED_DATABASES: JSON.stringify(
              Object.fromEntries(
                Object.entries(dedicated).map(([key, d]) => [
                  key,
                  { app: d.url('edusaas_app'), auth: d.url('edusaas_auth') },
                ]),
              ),
            ),
          }
        : {}),
      AUTH_EDGE_URL: url(edgePort),
      CONTROL_PLANE_URL: url(controlPort),
      CONTROL_PLANE_SERVICE_TOKEN: controlToken,
      CONTROL_ASSERTION_PUBLIC_KEY: controlKeys.publicKeyPem,
      EDGE_ASSERTION_PUBLIC_KEY: keys.publicKeyPem,
      MFA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      ...secrets,
    });
    apiEnv[region] = env;
    const messages = new LogMessageSender();
    const app = (
      await Test.createTestingModule({
        imports: [ApiModule.register(env, { messageSender: messages, txtLookup })],
      }).compile()
    ).createNestApplication({
      logger: appLogger ? [...appLogger] : false,
      rawBody: true,
    });
    await app.listen(port, '127.0.0.1');
    regions[region] = {
      region,
      app,
      url: url(port),
      messages,
      db,
      jobs: app.get(DataJobsService),
      notifications: app.get(NotificationsService),
      provision: (input) => app.get(ProvisioningService).provision(input),
      asSystem: (tenantId, fn) => app.get(TenantDb).runAsSystem(tenantId, fn),
    };
  }

  const controlEnv = controlEnvSchema.parse({
    APP_ENV: 'local',
    CONTROL_DATABASE_URL: globalDb.url('edusaas_control'),
    IDENTIFIER_PEPPER: secrets.IDENTIFIER_PEPPER,
    CONTROL_PLANE_SERVICE_TOKEN: controlToken,
    CONTROL_ASSERTION_PRIVATE_KEY: controlKeys.privateKeyPem,
    STAFF_MFA_ENCRYPTION_KEY: staffMfaKey,
    REGION_API_URLS: `in=${url(inPort)},us=${url(usPort)}`,
    // Tests run the expiry sweep and the billing clock themselves.
    SWEEP_INTERVAL_SECONDS: '0',
    BILLING_TICK_SECONDS: '0',
    SUPPORT_TICK_SECONDS: '0',
    CONTROL_PLANE_PUBLIC_URL: url(controlPort),
    ...opts.controlEnv,
  });
  const clock = new TestClock();
  const fx = new FakeFx();
  const billingMessages = new LogBillingSender();
  const supportMessages = new LogSupportSender();
  const controlApp = (
    await Test.createTestingModule({
      imports: [
        ControlModule.register(controlEnv, {
          clock,
          fx,
          billingSender: billingMessages,
          gateways: opts.gateways,
          supportSender: supportMessages,
          ...(opts.tracker !== undefined ? { tracker: opts.tracker } : {}),
        }),
      ],
    }).compile()
  ).createNestApplication<NestExpressApplication>({
    logger: appLogger ? [...appLogger] : false,
    rawBody: true,
  });
  configureControlApp(controlApp, controlEnv);
  await controlApp.listen(controlPort, '127.0.0.1');
  const billing: BillingHandle = {
    clock,
    fx,
    messages: billingMessages,
    tick: (opts = {}) => controlApp.get(BillingClockService).tick(clock.now(), opts),
  };

  const support: SupportHandle = {
    messages: supportMessages,
    tick: (o = {}) => controlApp.get(SupportClockService).tick(o),
  };

  return {
    edge: { app: edgeApp, url: url(edgePort) },
    support,
    control: { app: controlApp, url: url(controlPort), db: globalDb, mfaKey: staffMfaKey },
    billing,
    regions,
    dedicated,
    dns,
    apiEnv,
    async close() {
      await Promise.allSettled([
        controlApp.close(),
        edgeApp.close(),
        regions.in.app.close(),
        regions.us.app.close(),
      ]);
      await Promise.allSettled([
        globalDb.destroy(),
        inDb.destroy(),
        usDb.destroy(),
        ...dedicatedDbs.map((d) => d.destroy()),
      ]);
    },
  };
}

// ─── Clients ────────────────────────────────────────────────────────────────

export interface EdgeLogin {
  edgeToken: string;
  personId?: string;
  regions: Region[];
}

/** One-time-code sign-in at the edge; reads the code from whichever region sent it. */
export async function otpLogin(
  world: World,
  email: string,
  opts: { totpSecret?: string } = {},
): Promise<EdgeLogin> {
  const edge = request(world.edge.url);
  const start = await edge.post('/v1/login/otp/start').send({ identifier: email }).expect(200);
  const challengeId: string = start.body.challengeId;
  const region = challengeId.split('.')[0] as Region;
  const msg = world.regions[region].messages.lastTo(email);
  expect(msg?.template, `no code sent to ${email}`).toBe('login_otp');
  const verify = await edge
    .post('/v1/login/otp/verify')
    .send({ challengeId, code: msg!.params.code })
    .expect(200);
  if (verify.body.status === 'mfa_required') {
    if (!opts.totpSecret) throw new Error(`${email} needs a TOTP secret to sign in`);
    // The enrolment (or previous sign-in) used the current step; the next step is still in the window.
    const code = totpAt(opts.totpSecret, Date.now() + 30_000);
    const mfa = await edge
      .post('/v1/login/mfa')
      .send({ mfaToken: verify.body.mfaToken, code })
      .expect(200);
    return { edgeToken: mfa.body.token, regions: mfa.body.regions };
  }
  expect(verify.body.status).toBe('signed_in');
  return { edgeToken: verify.body.token, regions: verify.body.regions };
}

/** Assertion from the edge, exchanged for a session at the region's API. Returns the bearer token. */
export async function regionSession(
  world: World,
  login: EdgeLogin,
  region: Region,
): Promise<string> {
  const a = await request(world.edge.url)
    .post('/v1/assertions')
    .set('authorization', `Bearer ${login.edgeToken}`)
    .send({ region })
    .expect(201);
  expect(a.body.apiUrl).toBe(world.regions[region].url);
  const s = await request(world.regions[region].url)
    .post('/v1/auth/session')
    .send({ assertion: a.body.assertion })
    .expect(201);
  return s.body.token as string;
}

/** Signs in someone whose role requires MFA (Org Owner, Principal, Accountant), enrolling TOTP on first use. */
export async function mfaSession(
  world: World,
  email: string,
  region: Region,
  state: { totpSecret?: string } = {},
) {
  const login = await otpLogin(world, email, state);
  const token = await regionSession(world, login, region);
  if (!state.totpSecret) {
    const api = request(world.regions[region].url);
    const setup = await api
      .post('/v1/me/mfa/totp/setup')
      .set('authorization', `Bearer ${token}`)
      .expect(201);
    state.totpSecret = setup.body.secret as string;
    await api
      .post('/v1/me/mfa/totp/confirm')
      .set('authorization', `Bearer ${token}`)
      .send({ code: currentTotp(state.totpSecret) })
      .expect(204);
  }
  return { token, totpSecret: state.totpSecret };
}

/** Bearer-authenticated calls to one region, for one tenant. */
export function api(world: World, region: Region, token: string, tenantId?: string) {
  const base = request(world.regions[region].url);
  const auth = <T extends request.Test>(t: T) => {
    t.set('authorization', `Bearer ${token}`);
    if (tenantId) t.set('x-tenant-id', tenantId);
    return t;
  };
  return {
    get: (path: string) => auth(base.get(path)),
    post: (path: string, body: object = {}) => auth(base.post(path)).send(body),
    patch: (path: string, body: object = {}) => auth(base.patch(path)).send(body),
    put: (path: string, body: object = {}) => auth(base.put(path)).send(body),
    /** A raw upload (imports, documents): the bytes as the body. */
    upload: (path: string, bytes: Buffer | Uint8Array, contentType: string, name = 'file') =>
      auth(base.post(path))
        .set('content-type', contentType)
        .set('x-file-name', encodeURIComponent(name))
        .send(Buffer.from(bytes)),
    delete: (path: string) => auth(base.delete(path)),
    as: (otherTenant: string) => api(world, region, token, otherTenant),
  };
}

// ─── Fixtures ───────────────────────────────────────────────────────────────

export interface SchoolFixture {
  tenantId: string;
  ownerEmail: string;
  roleIds: Record<string, string>;
  mainBranch: string;
  northBranch: string;
  class8: string;
  section8A: string;
  section8B: string;
  northSection: string;
  maths: string;
  /** Child of the cross-region parent, in 8A. */
  child: string;
  /** In 8A, not the parent's child. */
  classmate: string;
  /** In the north branch. */
  northStudent: string;
}

/** An Indian school: two branches, Class 8 with sections A and B, Maths, three students. */
export async function seedSchool(
  region: RegionHandle,
  subdomain: string,
  ownerEmail: string,
): Promise<SchoolFixture> {
  const t = await region.provision({
    name: `${subdomain} School`,
    subdomain,
    orgType: 'school',
    country: 'IN',
    timezone: 'Asia/Kolkata',
    currency: 'INR',
    owner: { identifier: ownerEmail, displayName: 'School Owner' },
  });
  return region.asSystem(t.tenantId, async (trx) => {
    const tenant_id = t.tenantId;
    const north = await trx
      .insertInto('app.branch')
      .values({ tenant_id, name: 'North campus' })
      .returning('id')
      .executeTakeFirstOrThrow();
    const group = (
      branch_id: string,
      kind: 'class' | 'section',
      name: string,
      parent_id: string | null = null,
    ) =>
      trx
        .insertInto('app.academic_group')
        .values({ tenant_id, branch_id, kind, name, parent_id })
        .returning('id')
        .executeTakeFirstOrThrow();
    const class8 = await group(t.branchId, 'class', 'Class 8');
    const s8A = await group(t.branchId, 'section', '8A', class8.id);
    const s8B = await group(t.branchId, 'section', '8B', class8.id);
    const nClass = await group(north.id, 'class', 'Class 8 (North)');
    const nSection = await group(north.id, 'section', '8N', nClass.id);
    const maths = await trx
      .insertInto('app.subject')
      .values({ tenant_id, name: 'Mathematics', code: 'MATH' })
      .returning('id')
      .executeTakeFirstOrThrow();
    const student = (branch_id: string, group_id: string, full_name: string) =>
      trx
        .insertInto('app.student')
        .values({ tenant_id, branch_id, group_id, full_name })
        .returning('id')
        .executeTakeFirstOrThrow();
    const child = await student(t.branchId, s8A.id, 'Aarav (child)');
    const classmate = await student(t.branchId, s8A.id, 'Diya (classmate)');
    const northStudent = await student(north.id, nSection.id, 'Kabir (north)');
    return {
      tenantId: t.tenantId,
      ownerEmail,
      roleIds: t.roleIds,
      mainBranch: t.branchId,
      northBranch: north.id,
      class8: class8.id,
      section8A: s8A.id,
      section8B: s8B.id,
      northSection: nSection.id,
      maths: maths.id,
      child: child.id,
      classmate: classmate.id,
      northStudent: northStudent.id,
    };
  });
}

export interface CoachingFixture {
  tenantId: string;
  ownerEmail: string;
  roleIds: Record<string, string>;
  branch: string;
  batch: string;
  child: string;
  other: string;
}

/** A US coaching centre: one batch, two students. */
export async function seedCoaching(
  region: RegionHandle,
  subdomain: string,
  ownerEmail: string,
): Promise<CoachingFixture> {
  const t = await region.provision({
    name: `${subdomain} Coaching`,
    subdomain,
    orgType: 'coaching',
    country: 'US',
    timezone: 'America/New_York',
    currency: 'USD',
    owner: { identifier: ownerEmail, displayName: 'Coaching Owner' },
  });
  return region.asSystem(t.tenantId, async (trx) => {
    const tenant_id = t.tenantId;
    const batch = await trx
      .insertInto('app.academic_group')
      .values({ tenant_id, branch_id: t.branchId, kind: 'batch', name: 'SAT Prep' })
      .returning('id')
      .executeTakeFirstOrThrow();
    const student = (full_name: string) =>
      trx
        .insertInto('app.student')
        .values({ tenant_id, branch_id: t.branchId, group_id: batch.id, full_name })
        .returning('id')
        .executeTakeFirstOrThrow();
    const child = await student('Maya (child)');
    const other = await student('Noah');
    return {
      tenantId: t.tenantId,
      ownerEmail,
      roleIds: t.roleIds,
      branch: t.branchId,
      batch: batch.id,
      child: child.id,
      other: other.id,
    };
  });
}

/** Links a guardian membership to a student (the guardian UI arrives in Phase 5). */
export async function linkGuardian(
  region: RegionHandle,
  tenantId: string,
  studentId: string,
  guardianMembershipId: string,
) {
  await region.asSystem(tenantId, (trx) =>
    trx
      .insertInto('app.guardian_link')
      .values({
        tenant_id: tenantId,
        student_id: studentId,
        guardian_membership_id: guardianMembershipId,
      })
      .execute(),
  );
}

// ─── Platform staff (Admin console) ─────────────────────────────────────────

export interface StaffFixture {
  id: string;
  email: string;
  password: string;
  totpSecret: string;
}

/** An active staff member with a password and TOTP, holding the given role templates. */
export async function createStaff(
  world: World,
  email: string,
  templates: string[],
): Promise<StaffFixture> {
  const db = world.control.db.owner;
  const password = 'Staff-pass-' + randomBytes(6).toString('hex');
  const totpSecret = newTotpSecret();
  const s = await db
    .insertInto('platform.staff')
    .values({
      email,
      display_name: email.split('@')[0],
      status: 'active',
      password_hash: await hashPassword(password),
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  await db
    .insertInto('platform.staff_totp')
    .values({
      staff_id: s.id,
      secret_encrypted: encryptSecret(world.control.mfaKey, totpSecret),
      confirmed_at: new Date(),
    })
    .execute();
  if (!templates.length) return { id: s.id, email, password, totpSecret };
  const roles = await db
    .selectFrom('platform.role')
    .select('id')
    .where('template_key', 'in', templates)
    .execute();
  expect(roles).toHaveLength(templates.length);
  await db
    .insertInto('platform.staff_role')
    .values(roles.map((r: { id: string }) => ({ staff_id: s.id, role_id: r.id })))
    .execute();
  return { id: s.id, email, password, totpSecret };
}

export function staffApi(world: World, cookie: string) {
  const base = request(world.control.url);
  const auth = <T extends request.Test>(t: T) => t.set('cookie', cookie).set('x-eds-csrf', '1');
  return {
    get: (path: string) => auth(base.get(path)),
    post: (path: string, body: object = {}) => auth(base.post(path)).send(body),
    patch: (path: string, body: object = {}) => auth(base.patch(path)).send(body),
    delete: (path: string) => auth(base.delete(path)),
  };
}

export function cookieFrom(res: request.Response, name = 'eds_staff'): string {
  const raw = ([] as string[]).concat(res.headers['set-cookie'] ?? []);
  const c = raw.find((v) => v.startsWith(`${name}=`));
  expect(c, `no ${name} cookie`).toBeTruthy();
  return c!.split(';')[0]!;
}

/** Password + TOTP sign-in to the console. */
export async function staffLogin(world: World, staff: StaffFixture) {
  const base = request(world.control.url);
  const first = await base
    .post('/v1/auth/login/password')
    .send({ email: staff.email, password: staff.password })
    .expect(200);
  expect(first.body.status).toBe('mfa_required');
  const res = await base
    .post('/v1/auth/login/mfa')
    .send({ mfaToken: first.body.mfaToken, code: totpAt(staff.totpSecret, Date.now()) })
    .expect(200);
  expect(res.body.status).toBe('signed_in');
  return staffApi(world, cookieFrom(res));
}

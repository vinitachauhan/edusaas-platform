/**
 * Local demo data for Phase 1: `pnpm db:seed` (after `pnpm db:migrate all`).
 *
 *   India (edusaas_in)  Greenfield School   greenfield.localhost
 *   US    (edusaas_us)  Apex Coaching       apex.localhost
 *
 * One parent has a child in each, so the tenant switcher shows both regions.
 * Runs both regional modules in this process and writes the global directory
 * directly, so the auth edge does not need to be running.
 */
import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { INestApplicationContext } from '@nestjs/common';
import type { Kysely } from 'kysely';
import { loadDotEnv } from '@edusaas/config';
import { createDb } from '@edusaas/db';
import {
  findTenantBySubdomain,
  releaseTenant,
  reserveTenant,
  resolveOrCreatePerson,
  setTenantStatus,
} from '@edusaas/directory';
import type { Scope } from '@edusaas/permissions';
import { AppModule } from '../app.module';
import { AuditService } from '../audit/audit.service';
import { scopeColumns } from '../authz/scope-resolver';
import { apiEnvSchema, type ApiEnv } from '../env';
import { AccountsService } from '../identity/accounts.service';
import type { DirectoryClient } from '../infra/directory.client';
import { ProvisioningService } from '../provisioning/provisioning.service';
import { TenantDb } from '../tenancy/tenant-db.service';

// The control-plane schema is typed inside @edusaas/directory.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type GlobalDb = Kysely<any>;

/** Writes the global directory directly (the edge's internal API does the same). */
function directDirectory(db: GlobalDb): DirectoryClient {
  return {
    resolvePerson: (identifiers, region) =>
      resolveOrCreatePerson(db, identifiers, region as 'in' | 'us'),
    reserveTenant: (entry) => reserveTenant(db, { ...entry, region: entry.region as 'in' | 'us' }),
    setTenantStatus: (tenantId, status) => setTenantStatus(db, tenantId, status),
    releaseTenant: (tenantId) => releaseTenant(db, tenantId),
  };
}

interface MemberSpec {
  identifier: string;
  name: string;
  roles: Array<{ template: string; scope: Scope }>;
}

async function addMember(
  ctx: INestApplicationContext,
  tenantId: string,
  country: string,
  roleIds: Record<string, string>,
  spec: MemberSpec,
) {
  const accounts = ctx.get(AccountsService);
  const account = await accounts.ensureAccount(
    accounts.parseIdentifier(spec.identifier, country),
    spec.name,
  );
  return ctx.get(TenantDb).runAsSystem(tenantId, async (trx) => {
    const m = await trx
      .insertInto('app.membership')
      .values({ tenant_id: tenantId, user_id: account.userId, status: 'active' })
      .returning('id')
      .executeTakeFirstOrThrow();
    await ctx
      .get(AuditService)
      .record(
        trx,
        null,
        'member.added',
        { type: 'membership', id: m.id },
        { displayName: spec.name, source: 'seed' },
      );
    for (const r of spec.roles) {
      const roleId = roleIds[r.template];
      if (!roleId) throw new Error(`No ${r.template} role in this organisation type`);
      await trx
        .insertInto('app.role_assignment')
        .values({
          tenant_id: tenantId,
          membership_id: m.id,
          role_id: roleId,
          ...scopeColumns(r.scope),
        })
        .execute();
      await ctx
        .get(AuditService)
        .record(
          trx,
          null,
          'role.assigned',
          { type: 'membership', id: m.id },
          { roleId, template: r.template, scope: r.scope, source: 'seed' },
        );
    }
    return m.id;
  });
}

async function seedIndia(ctx: INestApplicationContext) {
  const t = await ctx.get(ProvisioningService).provision({
    name: 'Greenfield School',
    subdomain: 'greenfield',
    orgType: 'school',
    country: 'IN',
    timezone: 'Asia/Kolkata',
    currency: 'INR',
    owner: { identifier: 'owner@greenfield.test', displayName: 'Anita Rao (Owner)' },
  });
  const ids = await ctx.get(TenantDb).runAsSystem(t.tenantId, async (trx) => {
    const tenant_id = t.tenantId;
    const north = await trx
      .insertInto('app.branch')
      .values({ tenant_id, name: 'North campus', code: 'N' })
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
    const c8 = await group(t.branchId, 'class', 'Class 8');
    const s8A = await group(t.branchId, 'section', '8A', c8.id);
    await group(t.branchId, 'section', '8B', c8.id);
    const n8 = await group(north.id, 'class', 'Class 8');
    await group(north.id, 'section', '8A', n8.id);
    const maths = await trx
      .insertInto('app.subject')
      .values({ tenant_id, name: 'Mathematics', code: 'MATH' })
      .returning('id')
      .executeTakeFirstOrThrow();
    const child = await trx
      .insertInto('app.student')
      .values({
        tenant_id,
        branch_id: t.branchId,
        group_id: s8A.id,
        full_name: 'Aarav Sharma',
        admission_no: 'G-0801',
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await trx
      .insertInto('app.student')
      .values({
        tenant_id,
        branch_id: t.branchId,
        group_id: s8A.id,
        full_name: 'Diya Patel',
        admission_no: 'G-0802',
      })
      .execute();
    return { s8A: s8A.id, maths: maths.id, child: child.id };
  });
  const add = (spec: MemberSpec) => addMember(ctx, t.tenantId, 'IN', t.roleIds, spec);
  await add({
    identifier: 'vp@greenfield.test',
    name: 'Vikram Iyer (VP, Maths 8A)',
    roles: [
      { template: 'vice_principal', scope: { type: 'branch', branchId: t.branchId } },
      {
        template: 'subject_teacher',
        scope: { type: 'subject_in_group', groupId: ids.s8A, subjectId: ids.maths },
      },
    ],
  });
  await add({
    identifier: 'ct8a@greenfield.test',
    name: 'Meera Nair (Class Teacher 8A)',
    roles: [{ template: 'class_teacher', scope: { type: 'group', groupId: ids.s8A } }],
  });
  await add({
    identifier: 'rep8a@greenfield.test',
    name: 'Rohan Gupta (Class Rep 8A)',
    roles: [
      { template: 'student', scope: { type: 'self' } },
      { template: 'class_representative', scope: { type: 'group', groupId: ids.s8A } },
    ],
  });
  const parent = await add({
    identifier: 'parent@example.test',
    name: 'Priya Sharma (Parent)',
    roles: [{ template: 'parent', scope: { type: 'linked_children' } }],
  });
  await ctx.get(TenantDb).runAsSystem(t.tenantId, (trx) =>
    trx
      .insertInto('app.guardian_link')
      .values({
        tenant_id: t.tenantId,
        student_id: ids.child,
        guardian_membership_id: parent,
        relationship: 'mother',
      })
      .execute(),
  );
  return t.tenantId;
}

async function seedUs(ctx: INestApplicationContext) {
  const t = await ctx.get(ProvisioningService).provision({
    name: 'Apex Coaching',
    subdomain: 'apex',
    orgType: 'coaching',
    country: 'US',
    timezone: 'America/New_York',
    currency: 'USD',
    owner: { identifier: 'owner@apex.test', displayName: 'Jordan Lee (Owner)' },
  });
  const child = await ctx.get(TenantDb).runAsSystem(t.tenantId, async (trx) => {
    const batch = await trx
      .insertInto('app.academic_group')
      .values({
        tenant_id: t.tenantId,
        branch_id: t.branchId,
        kind: 'batch',
        name: 'SAT Prep – Fall',
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return trx
      .insertInto('app.student')
      .values({
        tenant_id: t.tenantId,
        branch_id: t.branchId,
        group_id: batch.id,
        full_name: 'Maya Sharma',
      })
      .returning('id')
      .executeTakeFirstOrThrow();
  });
  const parent = await addMember(ctx, t.tenantId, 'US', t.roleIds, {
    identifier: 'parent@example.test',
    name: 'Priya Sharma (Parent)',
    roles: [{ template: 'parent', scope: { type: 'linked_children' } }],
  });
  await ctx.get(TenantDb).runAsSystem(t.tenantId, (trx) =>
    trx
      .insertInto('app.guardian_link')
      .values({
        tenant_id: t.tenantId,
        student_id: child.id,
        guardian_membership_id: parent,
        relationship: 'mother',
      })
      .execute(),
  );
  return t.tenantId;
}

async function main() {
  const [envFile] = (await loadDotEnv()).slice(-1);
  if (!envFile) throw new Error('No .env found. Copy .env.example to .env and run pnpm dev:keys.');
  const globalUrl = process.env.GLOBAL_DATABASE_URL;
  if (!globalUrl) throw new Error('GLOBAL_DATABASE_URL is not set');
  const usOverrides = parseEnv(readFileSync(path.join(path.dirname(envFile), '.env.us'), 'utf8'));
  const envs: Record<'in' | 'us', ApiEnv> = {
    in: apiEnvSchema.parse({ ...process.env, REGION: 'in' }),
    us: apiEnvSchema.parse({ ...process.env, ...usOverrides }),
  };
  const globalDb: GlobalDb = createDb<Record<string, never>>({
    connectionString: globalUrl,
    applicationName: 'edusaas-seed',
  });
  const directory = directDirectory(globalDb);
  const log = new Logger('Seed');
  try {
    if (await findTenantBySubdomain(globalDb, 'greenfield')) {
      log.warn(
        'Already seeded. To start again: pnpm db:migrate all reset && pnpm db:migrate all latest && pnpm db:seed',
      );
      return;
    }
    for (const region of ['in', 'us'] as const) {
      const ctx = await NestFactory.createApplicationContext(
        AppModule.register(envs[region], { directory }),
        { logger: ['error', 'warn'] },
      );
      try {
        const tenantId = region === 'in' ? await seedIndia(ctx) : await seedUs(ctx);
        console.log(
          `Seeded ${region.toUpperCase()}: ${region === 'in' ? 'Greenfield School' : 'Apex Coaching'} (${tenantId})`,
        );
      } finally {
        await ctx.close();
      }
    }
    console.log('Sign in with a one-time code (printed by the API that sends it):');
    console.log(
      '  owner@greenfield.test  Org Owner, India (sets up two-step verification on first sign-in)',
    );
    console.log('  owner@apex.test        Org Owner, US');
    console.log('  vp@greenfield.test     Vice Principal + Maths teacher 8A');
    console.log('  ct8a@greenfield.test   Class Teacher 8A; rep8a@greenfield.test Class Rep 8A');
    console.log(
      '  parent@example.test    Parent in both organisations (tenant switcher shows India and US)',
    );
  } finally {
    await globalDb.destroy();
  }
}

main().catch((e: unknown) => {
  console.error(e);
  process.exitCode = 1;
});

import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkRls, withTenant } from '../src/index';
import { migratedDatabase } from './helpers';

describe('tenant row-level security', () => {
  let ctx: Awaited<ReturnType<typeof migratedDatabase>>;
  const tenantA = randomUUID();
  const tenantB = randomUUID();

  beforeAll(async () => {
    ctx = await migratedDatabase('region');
    await sql`create table app.note (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      body text not null
    )`.execute(ctx.owner);
    await sql`select app.enable_tenant_rls('app.note')`.execute(ctx.owner);
  });
  afterAll(async () => ctx?.destroy());

  it('passes the RLS check when every table follows its schema rule', async () => {
    expect(await checkRls(ctx.owner)).toEqual([]);
  });

  it('fails the RLS check on unprotected tables in every kind of schema', async () => {
    await sql`create table app.unprotected (id int primary key, body text)`.execute(ctx.owner);
    await sql`create table app.half_done (id int primary key, tenant_id uuid)`.execute(ctx.owner);
    await sql`alter table app.half_done enable row level security`.execute(ctx.owner);
    await sql`create table identity.open_profile (id int primary key)`.execute(ctx.owner);
    await sql`create table public.stray (id int primary key)`.execute(ctx.owner);
    try {
      expect(await checkRls(ctx.owner)).toEqual([
        {
          table: 'app.half_done',
          problems: ['tenant_id is nullable', 'row level security not forced', 'no RLS policy'],
        },
        {
          table: 'app.unprotected',
          problems: [
            'missing tenant_id column',
            'row level security not enabled',
            'row level security not forced',
            'no RLS policy',
          ],
        },
        {
          table: 'identity.open_profile',
          problems: [
            'row level security not enabled',
            'row level security not forced',
            'no RLS policy',
          ],
        },
        { table: 'public.stray', problems: ['schema "public" has no isolation rule'] },
      ]);
    } finally {
      await sql`drop table app.unprotected, app.half_done, identity.open_profile, public.stray`.execute(
        ctx.owner,
      );
    }
  });

  it('isolates tenants for the runtime role', async () => {
    await withTenant(ctx.app, { tenantId: tenantA, actorType: 'user' }, (trx) =>
      sql`insert into app.note (tenant_id, body) values (${tenantA}, 'A secret')`.execute(trx),
    );
    await withTenant(ctx.app, { tenantId: tenantB, actorType: 'user' }, (trx) =>
      sql`insert into app.note (tenant_id, body) values (${tenantB}, 'B secret')`.execute(trx),
    );

    const seenByA = await withTenant(ctx.app, { tenantId: tenantA, actorType: 'user' }, (trx) =>
      sql<{ body: string }>`select body from app.note`.execute(trx),
    );
    expect(seenByA.rows.map((r) => r.body)).toEqual(['A secret']);

    const updatedByB = await withTenant(ctx.app, { tenantId: tenantB, actorType: 'user' }, (trx) =>
      sql`update app.note set body = 'hacked' where tenant_id = ${tenantA}`.execute(trx),
    );
    expect(Number(updatedByB.numAffectedRows)).toBe(0);
  });

  it('fails closed when no tenant is set', async () => {
    const rows = await sql`select * from app.note`.execute(ctx.app);
    expect(rows.rows).toEqual([]);
  });

  it('rejects writing a row for another tenant', async () => {
    await expect(
      withTenant(ctx.app, { tenantId: tenantA, actorType: 'user' }, (trx) =>
        sql`insert into app.note (tenant_id, body) values (${tenantB}, 'smuggled')`.execute(trx),
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it('does not leak tenant context between pooled transactions', async () => {
    await withTenant(ctx.app, { tenantId: tenantA, actorType: 'user' }, async () => undefined);
    const { rows } = await sql<{
      t: string | null;
    }>`select current_setting('app.tenant_id', true) as t`.execute(ctx.app);
    expect(rows[0]?.t ?? '').toBe('');
  });

  it('runtime role cannot disable RLS or bypass it', async () => {
    await expect(
      sql`alter table app.note disable row level security`.execute(ctx.app),
    ).rejects.toThrow();
  });
});

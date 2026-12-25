import { randomUUID } from 'node:crypto';
import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import { inject } from 'vitest';
import { LOCAL_ROLE_PASSWORDS, type LocalRole } from './context';

export { LOCAL_ROLE_PASSWORDS, type LocalRole };

export function roleUrl(adminUrl: string, role: LocalRole, database: string): string {
  const u = new URL(adminUrl);
  u.username = role;
  u.password = LOCAL_ROLE_PASSWORDS[role];
  u.pathname = `/${database}`;
  return u.toString();
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyDb = Kysely<any>;

export interface TestDatabase {
  name: string;
  url(role: LocalRole): string;
  /** Owner connection (migrations, fixtures that bypass app rules). */
  owner: AnyDb;
  destroy(): Promise<void>;
}

export interface CreateTestDatabaseOptions {
  /** Name prefix, for example the database kind. */
  label?: string;
  /** Runs with the owner connection right after creation, for example migrations. */
  prepare?: (owner: AnyDb) => Promise<void>;
}

/** Creates a fresh database owned by edusaas_owner. Call destroy() in afterAll. */
export async function createTestDatabase(
  opts: CreateTestDatabaseOptions = {},
): Promise<TestDatabase> {
  const adminUrl = inject('pgAdminUrl');
  const name = `t_${opts.label ?? 'db'}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`create database ${name} owner edusaas_owner`);
  await admin.end();

  const owner: AnyDb = new Kysely({
    dialect: new PostgresDialect({
      pool: new pg.Pool({ connectionString: roleUrl(adminUrl, 'edusaas_owner', name), max: 2 }),
    }),
  });
  if (opts.prepare) await opts.prepare(owner);

  return {
    name,
    url: (role) => roleUrl(adminUrl, role, name),
    owner,
    async destroy() {
      await owner.destroy();
      const c = new pg.Client({ connectionString: adminUrl });
      await c.connect();
      await c.query(`drop database if exists ${name} with (force)`);
      await c.end();
    },
  };
}

/**
 * Vitest globalSetup: provides a superuser Postgres URL as `pgAdminUrl`.
 * - TEST_DATABASE_URL set (CI service container, docker compose): use it.
 * - Otherwise: start a throwaway embedded-postgres cluster in a temp dir.
 * Creates the cluster-wide local roles once; each test file creates its own databases.
 */
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';
import pg from 'pg';
import './context';

interface ProvideTarget {
  provide(key: 'pgAdminUrl', value: string): void;
}

/** Finds packages/db/sql/local-roles.sql by walking up to the workspace root. */
function rolesSql(): string {
  let dir = process.cwd();
  for (;;) {
    if (existsSync(path.join(dir, 'pnpm-workspace.yaml'))) {
      return readFileSync(path.join(dir, 'packages', 'db', 'sql', 'local-roles.sql'), 'utf8');
    }
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error('pnpm-workspace.yaml not found above ' + process.cwd());
    dir = parent;
  }
}

export default async function setup(project: ProvideTarget) {
  let adminUrl = process.env.TEST_DATABASE_URL;
  let teardown = async (): Promise<void> => undefined;

  if (!adminUrl) {
    const dir = mkdtempSync(path.join(tmpdir(), 'edusaas-pg-'));
    const port = 55000 + Math.floor(Math.random() * 5000);
    const server = new EmbeddedPostgres({
      databaseDir: dir,
      user: 'postgres',
      password: 'postgres',
      port,
      // We delete the directory ourselves below, tolerating Windows' EBUSY; the library's own cleanup throws on it.
      persistent: true,
      onLog: () => undefined,
    });
    await server.initialise();
    await server.start();
    adminUrl = `postgres://postgres:postgres@localhost:${port}/postgres`;
    teardown = async () => {
      // On Windows the postgres child can outlive stop() and hold its stdio pipes open,
      // which keeps Vitest from exiting. Wait for it, kill it if needed, release the pipes.
      const child = (server as unknown as { process?: ChildProcess }).process;
      await server.stop();
      if (child) {
        if (child.exitCode === null && child.signalCode === null) {
          await Promise.race([
            once(child, 'exit'),
            new Promise((r) => setTimeout(r, 5000).unref()),
          ]);
          if (child.exitCode === null && child.signalCode === null) child.kill();
        }
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
      }
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch {
        // Windows can hold the data directory briefly after shutdown; it is in the OS temp dir.
      }
    };
  }

  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  await client.query(rolesSql());
  await client.end();

  project.provide('pgAdminUrl', adminUrl);
  return teardown;
}

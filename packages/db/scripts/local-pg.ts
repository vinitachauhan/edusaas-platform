/**
 * Runs a real PostgreSQL server from npm (embedded-postgres) for machines without
 * Docker. Data persists in .local-pg/ at the repo root. Stop with Ctrl+C.
 * With Docker available, prefer `docker compose up -d`.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import EmbeddedPostgres from 'embedded-postgres';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..', '..');
const dataDir = path.join(root, '.local-pg', 'data');
const port = Number(process.env.LOCAL_PG_PORT ?? 5432);
const fresh = !existsSync(dataDir);

const server = new EmbeddedPostgres({
  databaseDir: dataDir,
  user: 'postgres',
  password: 'postgres',
  port,
  persistent: true,
});

if (fresh) await server.initialise();
await server.start();

const client = server.getPgClient();
await client.connect();
await client.query(readFileSync(path.join(here, '..', 'sql', 'local-roles.sql'), 'utf8'));
const existing = new Set(
  (
    await client.query<{ datname: string }>(
      `select datname from pg_database where datname like 'edusaas_%'`,
    )
  ).rows.map((r) => r.datname),
);
// Run each statement of local-databases.sql whose database does not exist yet.
const statements = readFileSync(path.join(here, '..', 'sql', 'local-databases.sql'), 'utf8')
  .split(';')
  .map((s) => s.replace(/--.*$/gm, '').trim())
  .filter(Boolean);
for (const stmt of statements) {
  const db = /DATABASE (edusaas_\w+)/.exec(stmt)?.[1];
  if (stmt.startsWith('CREATE DATABASE') && db && existing.has(db)) continue;
  await client.query(stmt);
}
await client.end();

console.log(`PostgreSQL running on port ${port}${fresh ? ' (new cluster)' : ''}`);
console.log('  Databases: edusaas_global (control plane), edusaas_in, edusaas_us');
console.log('Press Ctrl+C to stop.');

const stop = async () => {
  await server.stop();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
setInterval(() => undefined, 1 << 30);

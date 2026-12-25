/**
 * Restores one tenant's data from a point-in-time copy (ADR 0015 section 4).
 *
 *   pnpm tenant:restore <tenant-id> <pitr-owner-url> [--dry-run] [--include-tenant-row]
 *
 * The point-in-time copy is a separate database restored from backups (runbook:
 * docs/runbooks/restore-one-tenant.md); it is only read. DATABASE_OWNER_URL is the
 * shared regional database; a tenant in a dedicated database is restored there
 * (DEDICATED_DATABASE_OWNER_URLS). Always run --dry-run first and keep its output
 * with the incident.
 */
import { loadDotEnv } from '@edusaas/config';
import { createDb, readRoute, restoreTenant } from '../src/index';
import { dedicatedOwnerUrls, need } from './dedicated';

await loadDotEnv();
const args = process.argv.slice(2);
const [tenantId, fromUrl] = args.filter((a) => !a.startsWith('--'));
if (!tenantId || !fromUrl) {
  console.error(
    'Usage: tenant:restore <tenant-id> <pitr-owner-url> [--dry-run] [--include-tenant-row]',
  );
  process.exit(2);
}
const open = (url: string) =>
  createDb({ connectionString: url, maxConnections: 2, applicationName: 'edusaas-tenant-restore' });
const routing = open(need('DATABASE_OWNER_URL'));
const route = await readRoute(routing, tenantId);
let to = routing;
if (route.database_key) {
  const u = dedicatedOwnerUrls()[route.database_key];
  if (!u) throw new Error(`No owner URL for dedicated database "${route.database_key}"`);
  to = open(u);
}
const from = open(fromUrl);
try {
  const r = await restoreTenant({
    tenantId,
    routing,
    from,
    to,
    dryRun: args.includes('--dry-run'),
    includeTenantRow: args.includes('--include-tenant-row'),
    log: (l) => console.log(l),
  });
  for (const c of r.diff)
    if (!c.same) console.log(`DIFF  ${c.name}  backup ${c.source.rows}  live ${c.target.rows}`);
  console.log(
    r.copy
      ? `Restored ${r.copy.rows} rows in ${r.copy.tables.length} tables; all tables match the backup.`
      : `Dry run: ${r.diff.filter((c) => !c.same).length} tables differ; nothing changed.`,
  );
} catch (e) {
  console.error(`Restore failed; the live data is unchanged: ${(e as Error).message}`);
  process.exitCode = 1;
} finally {
  await Promise.all([...new Set([routing, to, from])].map((d) => d.destroy()));
}

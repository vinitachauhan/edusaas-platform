/**
 * Moves one tenant into an Enterprise dedicated database, or back (ADR 0015 section 2).
 *
 *   pnpm tenant:move <tenant-id> <key|shared> [--dry-run] [--purge-source]
 *
 * Owner-role URLs come from the environment:
 *   DATABASE_OWNER_URL            the shared regional database (routing, and the source or target)
 *   DEDICATED_DATABASE_OWNER_URLS JSON {"<key>": "<owner url>"} of this region's dedicated databases
 * The target database must already be migrated to the same version (pnpm db:migrate dedicated).
 * Runbook: docs/runbooks/tenant-move.md.
 */
import { loadDotEnv } from '@edusaas/config';
import { createDb, moveTenant, readRoute } from '../src/index';
import { dedicatedOwnerUrls, need } from './dedicated';

await loadDotEnv();
const args = process.argv.slice(2);
const [tenantId, to] = args.filter((a) => !a.startsWith('--'));
if (!tenantId || !to) {
  console.error('Usage: tenant:move <tenant-id> <key|shared> [--dry-run] [--purge-source]');
  process.exit(2);
}
const urls = dedicatedOwnerUrls();
const open = (url: string) =>
  createDb({ connectionString: url, maxConnections: 2, applicationName: 'edusaas-tenant-move' });
const routing = open(need('DATABASE_OWNER_URL'));
const route = await readRoute(routing, tenantId);
const urlOf = (key: string | null) => {
  if (!key) return need('DATABASE_OWNER_URL');
  const u = urls[key];
  if (!u) throw new Error(`No owner URL for dedicated database "${key}"`);
  return u;
};
const targetKey = to === 'shared' ? null : to;
const source = route.database_key ? open(urlOf(route.database_key)) : routing;
const target = targetKey ? open(urlOf(targetKey)) : routing;
try {
  const r = await moveTenant({
    tenantId,
    routing,
    source,
    target,
    targetKey,
    dryRun: args.includes('--dry-run'),
    purgeSource: args.includes('--purge-source'),
    log: (l) => console.log(l),
  });
  for (const c of r.check)
    if (c.source.rows || c.target.rows)
      console.log(
        `${c.same ? 'same' : 'DIFF'}  ${c.name}  source ${c.source.rows}  target ${c.target.rows}`,
      );
  console.log(r.switched ? `Moved ${tenantId} to ${to}.` : 'Dry run: nothing changed.');
  if (r.purged !== undefined) console.log(`Purged ${r.purged} rows from the old database.`);
} catch (e) {
  console.error(`Move failed, nothing switched: ${(e as Error).message}`);
  process.exitCode = 1;
} finally {
  await Promise.all([...new Set([routing, source, target])].map((d) => d.destroy()));
}

/**
 * Usage: pnpm db:migrate [all|global|in|us|dedicated] [latest|up|down|reset]
 * Defaults: all latest. Connects with the owner role.
 * `dedicated` (and `all`) also migrates each Enterprise dedicated database in
 * DEDICATED_DATABASE_OWNER_URLS (ADR 0015 section 2): they run the regional schema.
 */
import { loadDotEnv } from '@edusaas/config';
import { createDb, migrate, type MigrateCommand } from '../src/index';
import { dedicatedOwnerUrls } from './dedicated';
import { resolveTargets, TARGETS, targetUrl } from './targets';

await loadDotEnv();
const [targetArg, commandArg] = process.argv.slice(2);
const command = (commandArg ?? 'latest') as MigrateCommand;
if (!['latest', 'up', 'down', 'reset'].includes(command)) {
  console.error('Usage: migrate [all|global|in|us|dedicated] [latest|up|down|reset]');
  process.exit(2);
}
if (command === 'reset' && process.env.APP_ENV === 'production') {
  console.error('Refusing to reset a production database');
  process.exit(2);
}

const jobs: { name: string; url: () => string; kind: 'global' | 'region' }[] = [
  ...(targetArg === 'dedicated' ? [] : resolveTargets(targetArg)).map((name) => ({
    name,
    url: () => targetUrl(name),
    kind: TARGETS[name].kind,
  })),
  ...(!targetArg || targetArg === 'all' || targetArg === 'dedicated'
    ? Object.entries(dedicatedOwnerUrls()).map(([key, url]) => ({
        name: `dedicated:${key}`,
        url: () => url,
        kind: 'region' as const,
      }))
    : []),
];

for (const { name, url, kind } of jobs) {
  const db = createDb({
    connectionString: url(),
    maxConnections: 1,
    applicationName: 'edusaas-migrate',
  });
  try {
    const { error, results } = await migrate(db, kind, command);
    for (const r of results ?? []) {
      console.log(
        `[${name}] ${r.status === 'Success' ? '✓' : '✗'} ${r.direction.toLowerCase()} ${r.migrationName}`,
      );
    }
    if (!results?.length) console.log(`[${name}] nothing to do`);
    if (error) {
      console.error(`[${name}] migration failed:`, error);
      process.exitCode = 1;
      break;
    }
  } finally {
    await db.destroy();
  }
}

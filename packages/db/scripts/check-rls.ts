/** Usage: pnpm db:check-rls [all|global|in|us]. Exits 1 if any table breaks its schema's isolation rule. */
import { loadDotEnv } from '@edusaas/config';
import { checkRls, createDb, formatViolations } from '../src/index';
import { resolveTargets, targetUrl } from './targets';

await loadDotEnv();
for (const name of resolveTargets(process.argv[2])) {
  const db = createDb({
    connectionString: targetUrl(name),
    maxConnections: 1,
    applicationName: 'edusaas-check-rls',
  });
  try {
    const violations = await checkRls(db);
    if (violations.length) {
      console.error(
        `[${name}] RLS check failed for ${violations.length} table(s):\n${formatViolations(violations)}`,
      );
      process.exitCode = 1;
    } else {
      console.log(`[${name}] RLS check passed`);
    }
  } finally {
    await db.destroy();
  }
}

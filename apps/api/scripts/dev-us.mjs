// Second regional API (US) for local development: `pnpm dev:us`.
// The India instance (`pnpm dev`) owns the watch build in dist/; this one runs
// the same build with ENV_FILE=.env.us and restarts whenever it changes.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const entry = 'dist/main.js';
while (!existsSync(entry)) {
  console.log(
    `[api:us] waiting for ${entry} (start \`pnpm dev\` or run \`pnpm --filter @edusaas/api build\`)`,
  );
  await sleep(2000);
}
const child = spawn(process.execPath, ['--watch-path=dist', entry], {
  stdio: 'inherit',
  env: { ...process.env, ENV_FILE: '.env.us' },
});
child.on('exit', (code) => process.exit(code ?? 0));
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig));

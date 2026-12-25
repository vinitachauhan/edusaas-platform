/**
 * pnpm migrations:lint: checks every migration against the expand-and-contract
 * rules (src/migrations-lint.ts). Runs in CI on every pull request.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { lintMigration } from '../src/migrations-lint';

const here = path.dirname(fileURLToPath(import.meta.url));
let findings = 0;
for (const kind of ['global', 'region']) {
  const dir = path.join(here, '..', 'migrations', kind);
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith('.ts'))
    .sort()) {
    const name = file.replace(/\.ts$/, '');
    for (const f of lintMigration(name, readFileSync(path.join(dir, file), 'utf8'))) {
      findings++;
      console.error(`${kind}/${file}: [${f.rule}] ${f.message}`);
    }
  }
}
if (findings) {
  console.error(
    `${findings} finding(s). Fix them or add "// migrations-lint: allow <rule> (why)".`,
  );
  process.exit(1);
}
console.log('Migrations follow the expand-and-contract rules.');

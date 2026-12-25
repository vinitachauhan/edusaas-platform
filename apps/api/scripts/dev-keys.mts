/**
 * Usage: pnpm dev:keys
 * Fills the empty identity secrets in the repo's .env (creating it from
 * .env.example if needed) and creates .env.us from .env.us.example. Values
 * already set are kept. Settings added to .env.example since .env was made are
 * appended, so an older .env keeps working after an upgrade. Local development only: real keys live in the
 * secrets manager.
 */
import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateAssertionKeyPair } from '@edusaas/identity';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const envPath = path.join(root, '.env');

if (!existsSync(envPath)) {
  copyFileSync(path.join(root, '.env.example'), envPath);
  console.log('Created .env from .env.example');
}
const usPath = path.join(root, '.env.us');
if (!existsSync(usPath)) {
  copyFileSync(path.join(root, '.env.us.example'), usPath);
  console.log('Created .env.us from .env.us.example');
}

const keys = await generateAssertionKeyPair();
const controlKeys = await generateAssertionKeyPair();
const oneLine = (pem: string) => `"${pem.trim().replace(/\n/g, '\\n')}"`;
const values: Record<string, string> = {
  EDGE_ASSERTION_PRIVATE_KEY: oneLine(keys.privateKeyPem),
  EDGE_ASSERTION_PUBLIC_KEY: oneLine(keys.publicKeyPem),
  INTERNAL_SERVICE_TOKEN: randomBytes(32).toString('hex'),
  IDENTIFIER_PEPPER: randomBytes(32).toString('hex'),
  MFA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  CONTROL_ASSERTION_PRIVATE_KEY: oneLine(controlKeys.privateKeyPem),
  CONTROL_ASSERTION_PUBLIC_KEY: oneLine(controlKeys.publicKeyPem),
  CONTROL_PLANE_SERVICE_TOKEN: randomBytes(32).toString('hex'),
  STAFF_MFA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
};
const PAIRS = ['EDGE_ASSERTION_', 'CONTROL_ASSERTION_'];

let text = readFileSync(envPath, 'utf8');
const current = (name: string) => text.match(new RegExp(`^${name}=(.*)$`, 'm'))?.[1]?.trim() ?? '';
const has = (name: string) => new RegExp(`^${name}=`, 'm').test(text);
const added: string[] = [];

// Phase 2 renamed the regions' edge setting: CONTROL_PLANE_URL now names the Admin console API.
if (!has('AUTH_EDGE_URL') && has('CONTROL_PLANE_URL')) {
  text = text.replace(
    /^CONTROL_PLANE_URL=(.*)$/m,
    (_, v: string) => `AUTH_EDGE_URL=${v}\nCONTROL_PLANE_URL=http://localhost:4400`,
  );
  added.push('AUTH_EDGE_URL (was CONTROL_PLANE_URL)');
}
// Settings that .env.example has and .env does not.
const example = readFileSync(path.join(root, '.env.example'), 'utf8');
for (const m of example.matchAll(/^([A-Z][A-Z0-9_]*)=(.*)$/gm)) {
  if (has(m[1]!)) continue;
  text = `${text.trimEnd()}\n${m[1]}=${m[2]}\n`;
  added.push(m[1]!);
}

// A key pair is only written together, so a half-filled pair never mismatches.
const pairSet = (prefix: string) =>
  current(`${prefix}PRIVATE_KEY`) !== '' && current(`${prefix}PUBLIC_KEY`) !== '';
const filled: string[] = [];
for (const [name, value] of Object.entries(values)) {
  const pair = PAIRS.find((p) => name.startsWith(p));
  if (pair ? pairSet(pair) : current(name) !== '') continue;
  const line = `${name}=${value}`;
  text = new RegExp(`^${name}=.*$`, 'm').test(text)
    ? text.replace(new RegExp(`^${name}=.*$`, 'm'), () => line)
    : `${text.trimEnd()}\n${line}\n`;
  filled.push(name);
}
writeFileSync(envPath, text);
if (added.length) console.log(`Added to .env: ${added.join(', ')}`);
console.log(
  filled.length
    ? `Filled in .env: ${filled.join(', ')}`
    : 'All identity secrets are already set in .env',
);

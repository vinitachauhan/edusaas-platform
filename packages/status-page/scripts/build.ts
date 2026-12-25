/**
 * pnpm status:build: renders status/status.json to status/dist/index.html.
 * Publishing is docs/runbooks/status-page.md (aws s3 cp to the status bucket).
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderStatusPage } from '../src/index';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const input = JSON.parse(readFileSync(path.join(root, 'status', 'status.json'), 'utf8')) as unknown;
const out = path.join(root, 'status', 'dist');
mkdirSync(out, { recursive: true });
writeFileSync(path.join(out, 'index.html'), renderStatusPage(input));
console.log(`Wrote ${path.join(out, 'index.html')}`);

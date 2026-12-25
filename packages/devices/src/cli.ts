#!/usr/bin/env node
/**
 * The bridge for an attendance terminal or tracker that cannot call the API itself:
 *
 *   edusaas-device push --file attlog.dat [--format attlog|csv] --utc-offset +05:30
 *   edusaas-device fix "lat=..&lon=..&timestamp=.." [--trip <id>]
 *
 * Reads EDUSAAS_API_URL, EDUSAAS_TENANT_ID and EDUSAAS_DEVICE_KEY from the environment,
 * so the key never appears in a process list or shell history.
 */
import { readFileSync } from 'node:fs';
import { DeviceClient } from './client';
import { parseAttlog, parseCsv, parseOsmAnd } from './parsers';

function arg(args: string[], name: string) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}

function env(name: string) {
  const v = process.env[name];
  if (!v) {
    console.error(`Set ${name}.`);
    process.exit(2);
  }
  return v;
}

async function main(argv: string[]) {
  const [command, ...rest] = argv;
  if (command !== 'push' && command !== 'fix') {
    console.error(
      'Usage: edusaas-device push --file <path> [--format attlog|csv] --utc-offset +05:30',
    );
    console.error('       edusaas-device fix "<osmand query>" [--trip <id>]');
    return 2;
  }
  const client = new DeviceClient({
    baseUrl: env('EDUSAAS_API_URL'),
    tenantId: env('EDUSAAS_TENANT_ID'),
    key: env('EDUSAAS_DEVICE_KEY'),
  });
  if (command === 'fix') {
    const parsed = parseOsmAnd(rest[0] ?? '');
    if (!parsed) {
      console.error('Not a readable position report.');
      return 1;
    }
    const r = await client.pushFixes([parsed.fix], arg(rest, 'trip'));
    console.log(`Stored ${r.stored} fix(es).`);
    return 0;
  }
  const file = arg(rest, 'file');
  const offset = arg(rest, 'utc-offset');
  if (!file || !offset) {
    console.error(
      "Give --file and --utc-offset (the terminal clock's offset from UTC, e.g. +05:30).",
    );
    return 2;
  }
  const format = arg(rest, 'format') ?? (file.toLowerCase().endsWith('.csv') ? 'csv' : 'attlog');
  const text = readFileSync(file, 'utf8');
  const parsed =
    format === 'csv' ? parseCsv(text, { utcOffset: offset }) : parseAttlog(text, offset);
  for (const r of parsed.rejected) console.warn(`line ${r.line}: ${r.reason}`);
  if (!parsed.items.length) {
    console.error('No punches to send.');
    return parsed.rejected.length ? 1 : 0;
  }
  const out = await client.pushPunches(parsed.items);
  console.log(
    Object.entries(out.counts)
      .map(([k, v]) => `${k}: ${v}`)
      .join(', '),
  );
  for (const r of out.results.filter((x) => x.result === 'unknown_code'))
    console.warn(`unknown code ${r.code} at ${r.at}`);
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e: Error) => {
    console.error(e.message);
    process.exit(1);
  },
);

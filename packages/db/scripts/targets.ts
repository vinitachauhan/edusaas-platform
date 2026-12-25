import type { DatabaseKind } from '../src/index';

/**
 * Local and CI database targets. Each maps to an owner-role URL env var.
 * Real environments run one target per deploy with DATABASE_OWNER_URL.
 */
export const TARGETS = {
  global: { kind: 'global', env: 'GLOBAL_DATABASE_OWNER_URL' },
  in: { kind: 'region', env: 'IN_DATABASE_OWNER_URL' },
  us: { kind: 'region', env: 'US_DATABASE_OWNER_URL' },
} as const satisfies Record<string, { kind: DatabaseKind; env: string }>;

export type TargetName = keyof typeof TARGETS;

export function resolveTargets(arg: string | undefined): TargetName[] {
  if (!arg || arg === 'all') return Object.keys(TARGETS) as TargetName[];
  if (arg in TARGETS) return [arg as TargetName];
  throw new Error(`Unknown target "${arg}". Use one of: all, ${Object.keys(TARGETS).join(', ')}`);
}

export function targetUrl(name: TargetName): string {
  const url = process.env[TARGETS[name].env];
  if (!url) throw new Error(`${TARGETS[name].env} is not set (see .env.example)`);
  return url;
}

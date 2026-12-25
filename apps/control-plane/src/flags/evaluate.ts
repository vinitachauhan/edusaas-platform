import { createHash } from 'node:crypto';
import type { FlagRuleKind } from '@edusaas/db';

export interface FlagDefinition {
  key: string;
  defaultEnabled: boolean;
  rules: Array<{
    kind: FlagRuleKind;
    value: string | null;
    percent: number | null;
    enabled: boolean;
  }>;
}

export interface FlagSubject {
  tenantId: string;
  planKey: string | null;
  orgType: string;
}

/** Stable 0–99 bucket for a tenant and flag, so a rollout percentage only ever adds tenants. */
export function rolloutBucket(flagKey: string, tenantId: string): number {
  return createHash('sha256').update(`${flagKey}:${tenantId}`).digest().readUInt32BE(0) % 100;
}

/**
 * Precedence (ADR 0004): a tenant rule, then the tenant's plan, then its org
 * type, then a percentage rollout, then the flag's default.
 */
export function evaluateFlag(flag: FlagDefinition, t: FlagSubject): boolean {
  const find = (kind: FlagRuleKind, value: string | null) =>
    value === null ? undefined : flag.rules.find((r) => r.kind === kind && r.value === value);
  const rule = find('tenant', t.tenantId) ?? find('plan', t.planKey) ?? find('org_type', t.orgType);
  if (rule) return rule.enabled;
  const pct = flag.rules.find((r) => r.kind === 'percentage');
  if (pct && pct.percent !== null && rolloutBucket(flag.key, t.tenantId) < pct.percent)
    return pct.enabled;
  return flag.defaultEnabled;
}

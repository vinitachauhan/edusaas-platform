import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { evaluateFlag, type FlagDefinition, rolloutBucket } from '../src/flags/evaluate';

const tenant = { tenantId: randomUUID(), planKey: 'growth', orgType: 'school' };
const flag = (rules: FlagDefinition['rules'], defaultEnabled = false): FlagDefinition => ({
  key: 'new_timetable',
  defaultEnabled,
  rules,
});

describe('feature flag evaluation (ADR 0004)', () => {
  it('falls back to the default', () => {
    expect(evaluateFlag(flag([]), tenant)).toBe(false);
    expect(evaluateFlag(flag([], true), tenant)).toBe(true);
  });

  it('applies tenant > plan > org type > percentage', () => {
    const all: FlagDefinition['rules'] = [
      { kind: 'percentage', value: null, percent: 100, enabled: true },
      { kind: 'org_type', value: 'school', enabled: false, percent: null },
      { kind: 'plan', value: 'growth', enabled: true, percent: null },
      { kind: 'tenant', value: tenant.tenantId, enabled: false, percent: null },
    ];
    expect(evaluateFlag(flag(all), tenant)).toBe(false);
    expect(evaluateFlag(flag(all.slice(0, 3)), tenant)).toBe(true);
    expect(evaluateFlag(flag(all.slice(0, 2)), tenant)).toBe(false);
    expect(evaluateFlag(flag(all.slice(0, 1)), tenant)).toBe(true);
  });

  it('ignores rules for other tenants, plans and org types', () => {
    const rules: FlagDefinition['rules'] = [
      { kind: 'tenant', value: randomUUID(), enabled: true, percent: null },
      { kind: 'plan', value: 'enterprise', enabled: true, percent: null },
      { kind: 'org_type', value: 'coaching', enabled: true, percent: null },
    ];
    expect(evaluateFlag(flag(rules), tenant)).toBe(false);
    expect(evaluateFlag(flag(rules), { ...tenant, planKey: null })).toBe(false);
  });

  it('rolls out by a stable bucket, so raising the percentage only adds tenants', () => {
    const ids = Array.from({ length: 2000 }, () => randomUUID());
    const on = (pct: number) =>
      new Set(
        ids.filter((id) =>
          evaluateFlag(flag([{ kind: 'percentage', value: null, percent: pct, enabled: true }]), {
            ...tenant,
            tenantId: id,
          }),
        ),
      );
    const at10 = on(10);
    const at50 = on(50);
    for (const id of at10) expect(at50.has(id)).toBe(true);
    expect(at10.size / ids.length).toBeGreaterThan(0.06);
    expect(at10.size / ids.length).toBeLessThan(0.14);
    expect(on(0).size).toBe(0);
    expect(on(100).size).toBe(ids.length);
    expect(rolloutBucket('a', ids[0]!)).toBe(rolloutBucket('a', ids[0]!));
  });
});

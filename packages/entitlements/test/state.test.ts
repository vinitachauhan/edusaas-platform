import { describe, expect, it } from 'vitest';
import {
  checkEntitlement,
  isActionAllowed,
  SUBSCRIPTION_STATES,
  STATE_ACTIONS,
} from '../src/index';

describe('subscription state entitlements', () => {
  it('covers every state', () => {
    for (const s of SUBSCRIPTION_STATES) expect(STATE_ACTIONS[s]).toBeDefined();
  });

  it('read_only blocks staff writes but allows parents to pay fees', () => {
    expect(isActionAllowed('read_only', 'write')).toBe(false);
    expect(isActionAllowed('read_only', 'parent_fee_payment')).toBe(true);
    expect(isActionAllowed('read_only', 'export')).toBe(true);
  });

  it('deleted allows nothing', () => {
    expect(isActionAllowed('deleted', 'login')).toBe(false);
  });
});

describe('checkEntitlement', () => {
  const base = {
    enabledModules: 'all' as const,
    permissionKey: 'marks.enter',
    module: 'assessment',
    action: 'write' as const,
  };

  it('blocks writes for read_only tenants but lets parents pay', () => {
    expect(checkEntitlement({ ...base, state: 'read_only' })).toEqual({
      allowed: false,
      reason: 'subscription_state',
    });
    expect(
      checkEntitlement({ ...base, state: 'read_only', permissionKey: 'fees.pay', module: 'fees' }),
    ).toEqual({ allowed: true });
  });

  it('blocks modules outside the plan, except core', () => {
    const plan = { ...base, state: 'active' as const, enabledModules: ['attendance'] };
    expect(checkEntitlement(plan)).toEqual({ allowed: false, reason: 'module_not_in_plan' });
    expect(checkEntitlement({ ...plan, module: 'core', permissionKey: 'roles.manage' })).toEqual({
      allowed: true,
    });
  });
});

describe('billing stays possible', () => {
  it('lets a read-only or suspended tenant pay, but not a deleted one', () => {
    const pay = {
      enabledModules: 'all' as const,
      permissionKey: 'tenant.billing.manage',
      module: 'core',
      action: 'write' as const,
    };
    expect(checkEntitlement({ ...pay, state: 'read_only' })).toEqual({ allowed: true });
    expect(checkEntitlement({ ...pay, state: 'suspended' })).toEqual({ allowed: true });
    expect(checkEntitlement({ ...pay, state: 'deleted' })).toEqual({
      allowed: false,
      reason: 'subscription_state',
    });
  });
});

describe('support and data rights stay possible', () => {
  it('lets a read-only or suspended tenant contact support and handle DPDP requests', () => {
    for (const permissionKey of ['support.contact', 'privacy.requests.manage']) {
      const req = {
        enabledModules: 'all' as const,
        permissionKey,
        module: 'core',
        action: 'write' as const,
      };
      expect(checkEntitlement({ ...req, state: 'read_only' })).toEqual({ allowed: true });
      expect(checkEntitlement({ ...req, state: 'suspended' })).toEqual({ allowed: true });
      expect(checkEntitlement({ ...req, state: 'deleted' })).toEqual({
        allowed: false,
        reason: 'subscription_state',
      });
    }
    // Ordinary writes stay blocked while suspended.
    expect(
      checkEntitlement({
        enabledModules: 'all',
        permissionKey: 'roles.manage',
        module: 'core',
        action: 'write',
        state: 'suspended',
      }),
    ).toEqual({ allowed: false, reason: 'subscription_state' });
  });
});

describe('plans and add-ons', () => {
  it('combines plan and add-ons, keeping unlimited limits unlimited', async () => {
    const { combineEntitlements, DEFAULT_PLANS, exceedsLimit } = await import('../src/index');
    const growth = DEFAULT_PLANS.find((p) => p.key === 'growth')!;
    const e = combineEntitlements(growth, [
      { grant: { limits: { branches: 1 } }, quantity: 2 },
      { grant: { features: ['white_label'] }, quantity: 1 },
      { grant: { limits: { branches: 5 } }, quantity: 0 },
    ]);
    expect(e.limits.branches).toBe(5);
    expect(e.limits.staff).toBeNull();
    expect(e.features).toContain('white_label');
    expect(exceedsLimit(e.limits, 'branches', 6)).toBe(true);
    expect(exceedsLimit(e.limits, 'staff', 10_000)).toBe(false);
    expect(exceedsLimit(null, 'branches', 99)).toBe(false);
  });
  it('seeds plans whose modules are real permission modules', async () => {
    const { DEFAULT_PLANS } = await import('../src/index');
    const { MODULES } = await import('@edusaas/permissions');
    for (const p of DEFAULT_PLANS) for (const m of p.modules) expect(MODULES).toContain(m);
  });
});

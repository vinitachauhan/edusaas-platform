import { describe, expect, it } from 'vitest';
import { PERMISSIONS } from '../src/catalogue';
import {
  getPlatformTemplate,
  missingForAssignment,
  PLATFORM_PERMISSIONS,
  PLATFORM_ROLE_TEMPLATES,
  validatePlatformCatalogue,
} from '../src/platform';

const perms = (key: string) => new Set(getPlatformTemplate(key)!.permissions);

describe('platform catalogue', () => {
  it('is valid and separate from tenant permissions', () => {
    expect(validatePlatformCatalogue()).toEqual([]);
    const tenantKeys = new Set(PERMISSIONS.map((p) => p.key));
    for (const p of PLATFORM_PERMISSIONS) expect(tenantKeys.has(p.key)).toBe(false);
  });

  it('has the eight roles from the draft, with Super Admin holding everything', () => {
    expect(PLATFORM_ROLE_TEMPLATES.map((t) => t.name)).toEqual([
      'Super Admin',
      'Platform Admin',
      'Billing / Finance',
      'Support Lead',
      'Support Agent',
      'Developer',
      'DevOps / SRE',
      'Sales / Onboarding',
    ]);
    expect(perms('super_admin').size).toBe(PLATFORM_PERMISSIONS.length);
    expect(getPlatformTemplate('super_admin')!.system).toBe(true);
  });

  it('matches the draft’s "cannot do" column', () => {
    // Platform Admin: change pricing or platform roles.
    expect(perms('platform_admin').has('platform.pricing.manage')).toBe(false);
    expect(perms('platform_admin').has('platform.roles.manage')).toBe(false);
    // Support Lead: edit billing or plans. Support Agent: export or delete; impersonation needs approval.
    for (const k of ['platform.billing.manage', 'platform.plans.manage'])
      expect(perms('support_lead').has(k)).toBe(false);
    expect(perms('support_agent').has('platform.impersonation.approve')).toBe(false);
    expect(
      [...perms('support_agent')].some((k) => k.includes('delete') || k.includes('data_requests')),
    ).toBe(false);
    // Developer: flags outside production only; tenant data only through break-glass.
    expect(perms('developer').has('platform.flags.manage')).toBe(false);
    expect(perms('developer').has('platform.flags.manage_nonprod')).toBe(true);
    expect(perms('developer').has('platform.breakglass.approve')).toBe(false);
    // SRE and Super Admin approve break-glass.
    expect(perms('sre').has('platform.breakglass.approve')).toBe(true);
    // SRE: change billing or plans.
    expect(
      [...perms('sre')].some(
        (k) => k.startsWith('platform.billing.') || k.startsWith('platform.plans.'),
      ),
    ).toBe(false);
    // Sales: demo tenants only.
    expect(perms('sales_onboarding').has('platform.tenants.create')).toBe(false);
    expect(perms('sales_onboarding').has('platform.tenants.create_demo')).toBe(true);
  });

  describe('escalation rule', () => {
    it('lets a Platform Admin appoint Support Agents and Sales, not Leads, Finance or Super Admins', () => {
      const held = perms('platform_admin');
      expect(missingForAssignment(held, getPlatformTemplate('support_agent')!.permissions)).toEqual(
        [],
      );
      expect(
        missingForAssignment(held, getPlatformTemplate('sales_onboarding')!.permissions),
      ).toEqual([]);
      expect(missingForAssignment(held, getPlatformTemplate('support_lead')!.permissions)).toEqual([
        'platform.impersonation.approve',
      ]);
      expect(
        missingForAssignment(held, getPlatformTemplate('billing_finance')!.permissions),
      ).toEqual(['platform.billing.manage']);
      expect(
        missingForAssignment(held, getPlatformTemplate('super_admin')!.permissions).length,
      ).toBeGreaterThan(3);
    });

    it('lets a Super Admin appoint anyone', () => {
      const held = perms('super_admin');
      for (const t of PLATFORM_ROLE_TEMPLATES)
        expect(missingForAssignment(held, t.permissions)).toEqual([]);
    });
  });
});

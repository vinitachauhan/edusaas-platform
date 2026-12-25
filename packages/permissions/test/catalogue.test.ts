import { describe, expect, it } from 'vitest';
import { getPermission, MODULES, PERMISSIONS, validateCatalogue } from '../src/index';

describe('permission catalogue', () => {
  it('is valid', () => {
    expect(validateCatalogue(PERMISSIONS)).toEqual([]);
  });

  it('includes the examples named in the requirements', () => {
    for (const key of ['attendance.mark', 'marks.publish', 'fees.refund', 'marks.enter']) {
      expect(getPermission(key), key).toBeDefined();
    }
  });

  it('covers every entitlement module', () => {
    const used = new Set(PERMISSIONS.map((p) => p.module));
    expect(MODULES.filter((m) => !used.has(m))).toEqual([]);
  });

  it('marks money, role and settings permissions as sensitive', () => {
    for (const key of [
      'fees.refund',
      'payouts.approve',
      'roles.manage',
      'members.manage',
      'marks.publish',
      'data.export',
    ]) {
      expect(getPermission(key)?.sensitive, key).toBe(true);
    }
    expect(getPermission('attendance.mark')?.sensitive).toBeUndefined();
  });

  it('catches malformed, duplicate and badly delegable entries', () => {
    const errors = validateCatalogue([
      { key: 'Bad Key', module: 'core', action: 'read', description: '', scopes: ['tenant'] },
      { key: 'a.b', module: 'core', action: 'read', description: '', scopes: [] },
      { key: 'a.b', module: 'core', action: 'read', description: '', scopes: ['tenant'] },
      {
        key: 'a.c',
        module: 'core',
        action: 'write',
        description: '',
        scopes: ['tenant'],
        delegable: true,
      },
    ]);
    expect(errors).toHaveLength(4);
  });
});

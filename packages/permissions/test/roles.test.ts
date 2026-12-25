import { describe, expect, it } from 'vitest';
import { getPermission, ORG_TYPES, ROLE_TEMPLATES, templateName, templatesFor } from '../src/index';

describe('role templates', () => {
  it('have unique keys and only known permissions', () => {
    expect(new Set(ROLE_TEMPLATES.map((t) => t.key)).size).toBe(ROLE_TEMPLATES.length);
    for (const t of ROLE_TEMPLATES) {
      for (const k of t.permissions) expect(getPermission(k), `${t.key} → ${k}`).toBeDefined();
      expect(new Set(t.permissions).size, `${t.key} has duplicates`).toBe(t.permissions.length);
    }
  });

  it('every permission in a template applies at its default scope', () => {
    for (const t of ROLE_TEMPLATES) {
      expect(t.allowedScopes).toContain(t.defaultScope);
      const unusable = t.permissions.filter(
        (k) => !getPermission(k)!.scopes.includes(t.defaultScope),
      );
      expect(unusable, `${t.key} at ${t.defaultScope}`).toEqual([]);
    }
  });

  it('seeds the draft roles for a school', () => {
    expect(templatesFor('school').map((t) => t.key)).toEqual(
      expect.arrayContaining([
        'org_owner',
        'director',
        'manager',
        'principal',
        'vice_principal',
        'hod',
        'accountant',
        'receptionist',
        'service_worker',
        'teacher',
        'subject_teacher',
        'class_teacher',
        'class_representative',
        'student',
        'parent',
      ]),
    );
  });

  it('gives an individual teacher the lite set', () => {
    expect(
      templatesFor('individual')
        .map((t) => t.key)
        .sort(),
    ).toEqual(['org_owner', 'parent', 'student']);
  });

  it('every org type has an owner, students and parents', () => {
    for (const o of ORG_TYPES) {
      const keys = templatesFor(o).map((t) => t.key);
      expect(keys).toEqual(expect.arrayContaining(['org_owner', 'student', 'parent']));
    }
  });

  it('adapts names by org type', () => {
    const ct = ROLE_TEMPLATES.find((t) => t.key === 'class_teacher')!;
    expect(templateName(ct, 'school')).toBe('Class Teacher');
    expect(templateName(ct, 'coaching')).toBe('Batch Coordinator');
  });

  it('vice principal is principal minus settings, keeping timetable and substitutions', () => {
    const vp = ROLE_TEMPLATES.find((t) => t.key === 'vice_principal')!;
    expect(vp.permissions).toContain('timetable.manage');
    expect(vp.permissions).toContain('substitutions.manage');
    expect(vp.permissions).not.toContain('org.structure.manage');
    expect(vp.permissions).not.toContain('marks.publish');
  });

  it('class representatives are read-only plus notices by default', () => {
    const cr = ROLE_TEMPLATES.find((t) => t.key === 'class_representative')!;
    const writes = cr.permissions.filter((k) => getPermission(k)!.action !== 'read');
    expect(writes).toEqual(['notices.post']);
  });
});

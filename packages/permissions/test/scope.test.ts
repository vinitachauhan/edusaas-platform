import { describe, expect, it } from 'vitest';
import {
  can,
  effectiveGrants,
  getTemplate,
  holdsAnywhere,
  type Subject,
  type Target,
} from '../src/index';

const B1 = 'branch-1';
const B2 = 'branch-2';
const CLASS6 = 'class-6';
const S6A = 'section-6a';
const S6B = 'section-6b';
const MATHS = 'subject-maths';
const SCIENCE = 'subject-science';
const SCI_DEPT = 'dept-science';

const nobody: Subject = {
  userId: 'u-vp',
  studentIds: [],
  enrolledGroupIds: [],
  childStudentIds: [],
  childGroupIds: [],
};
const section = (groupId: string, extra: Partial<Target> = {}): Target => ({
  branchId: B1,
  groupIds: [groupId, CLASS6],
  ...extra,
});

function rolePermissions(key: string) {
  return getTemplate(key)!.permissions;
}

describe('Vice Principal who also teaches Maths in 6A (union limited by scope)', () => {
  const grants = effectiveGrants([
    {
      assignmentId: 'a1',
      roleId: 'vp',
      permissions: rolePermissions('vice_principal'),
      scope: { type: 'branch', branchId: B1 },
    },
    {
      assignmentId: 'a2',
      roleId: 'st',
      permissions: rolePermissions('subject_teacher'),
      scope: { type: 'subject_in_group', groupId: S6A, subjectId: MATHS },
    },
  ]);

  it('enters Maths marks for 6A through the Subject Teacher role', () => {
    expect(can(grants, 'marks.enter', section(S6A, { subjectId: MATHS }), nobody)).toBe(true);
  });

  it('cannot enter Science marks in 6A or Maths marks in 6B', () => {
    expect(can(grants, 'marks.enter', section(S6A, { subjectId: SCIENCE }), nobody)).toBe(false);
    expect(can(grants, 'marks.enter', section(S6B, { subjectId: MATHS }), nobody)).toBe(false);
  });

  it('manages the timetable in their own branch only, through the VP role', () => {
    expect(can(grants, 'timetable.manage', { branchId: B1 }, nobody)).toBe(true);
    expect(can(grants, 'timetable.manage', { branchId: B2 }, nobody)).toBe(false);
  });

  it('views attendance of any section in the branch (VP), marks it only for Maths 6A', () => {
    expect(can(grants, 'attendance.view', section(S6B), nobody)).toBe(true);
    expect(can(grants, 'attendance.mark', section(S6A, { subjectId: MATHS }), nobody)).toBe(true);
    expect(can(grants, 'attendance.mark', section(S6B, { subjectId: MATHS }), nobody)).toBe(false);
  });

  it('cannot publish results (removed from VP)', () => {
    expect(holdsAnywhere(grants, 'marks.publish')).toBe(false);
  });
});

describe('scope coverage', () => {
  it('a Class Teacher of Class 6 covers its sections through group ancestry', () => {
    const grants = effectiveGrants([
      {
        assignmentId: 'a',
        roleId: 'ct',
        permissions: ['students.view'],
        scope: { type: 'group', groupId: CLASS6 },
      },
    ]);
    expect(can(grants, 'students.view', section(S6A), nobody)).toBe(true);
    expect(can(grants, 'students.view', { branchId: B1, groupIds: ['class-7'] }, nobody)).toBe(
      false,
    );
  });

  it('department scope covers resources tagged with that department', () => {
    const grants = effectiveGrants([
      {
        assignmentId: 'a',
        roleId: 'hod',
        permissions: rolePermissions('hod'),
        scope: { type: 'department', departmentId: SCI_DEPT },
      },
    ]);
    expect(can(grants, 'marks.moderate', { branchId: B1, departmentIds: [SCI_DEPT] }, nobody)).toBe(
      true,
    );
    expect(
      can(grants, 'marks.moderate', { branchId: B1, departmentIds: ['dept-arts'] }, nobody),
    ).toBe(false);
  });

  it('branch_set covers listed branches only', () => {
    const grants = effectiveGrants([
      {
        assignmentId: 'a',
        roleId: 'd',
        permissions: ['reports.view'],
        scope: { type: 'branch_set', branchIds: [B1] },
      },
    ]);
    expect(can(grants, 'reports.view', { branchId: B1 }, nobody)).toBe(true);
    expect(can(grants, 'reports.view', { branchId: B2 }, nobody)).toBe(false);
  });

  it('only tenant scope covers a tenant-wide target', () => {
    const branch = effectiveGrants([
      {
        assignmentId: 'a',
        roleId: 'p',
        permissions: ['audit.view'],
        scope: { type: 'branch', branchId: B1 },
      },
    ]);
    const tenant = effectiveGrants([
      { assignmentId: 'a', roleId: 'o', permissions: ['audit.view'], scope: { type: 'tenant' } },
    ]);
    expect(can(branch, 'audit.view', {}, nobody)).toBe(false);
    expect(can(tenant, 'audit.view', {}, nobody)).toBe(true);
  });

  it('parents see only their own children', () => {
    const parent: Subject = {
      userId: 'u-p',
      studentIds: [],
      enrolledGroupIds: [],
      childStudentIds: ['stu-1'],
      childGroupIds: [S6A, CLASS6],
    };
    const grants = effectiveGrants([
      {
        assignmentId: 'a',
        roleId: 'parent',
        permissions: rolePermissions('parent'),
        scope: { type: 'linked_children' },
      },
    ]);
    expect(can(grants, 'results.view', { studentId: 'stu-1' }, parent)).toBe(true);
    expect(can(grants, 'results.view', { studentId: 'stu-2' }, parent)).toBe(false);
    expect(can(grants, 'timetable.view', section(S6A), parent)).toBe(true);
    expect(can(grants, 'timetable.view', section(S6B), parent)).toBe(false);
    // A notice to all of Class 6 reaches the parent; one to sibling section 6B does not.
    expect(can(grants, 'notices.view', { branchId: B1, groupIds: [CLASS6] }, parent)).toBe(true);
    expect(can(grants, 'notices.view', { branchId: B1, groupIds: [S6B, CLASS6] }, parent)).toBe(
      false,
    );
    expect(can(grants, 'payroll.view', { userId: 'u-p' }, parent)).toBe(false);
  });

  it('students see only themselves', () => {
    const student: Subject = {
      userId: 'u-s',
      studentIds: ['stu-1'],
      enrolledGroupIds: [S6A],
      childStudentIds: [],
      childGroupIds: [],
    };
    const grants = effectiveGrants([
      {
        assignmentId: 'a',
        roleId: 'student',
        permissions: rolePermissions('student'),
        scope: { type: 'self' },
      },
    ]);
    expect(can(grants, 'attendance.view', { studentId: 'stu-1' }, student)).toBe(true);
    expect(can(grants, 'attendance.view', { studentId: 'stu-2' }, student)).toBe(false);
  });

  it('drops permissions that do not apply at the assignment scope', () => {
    // fees.refund cannot be granted at group scope, so a custom role with it does nothing there.
    const grants = effectiveGrants([
      {
        assignmentId: 'a',
        roleId: 'custom',
        permissions: ['fees.refund', 'unknown.perm'],
        scope: { type: 'group', groupId: S6A },
      },
    ]);
    expect(grants).toEqual([]);
  });

  it('delegated grants apply to their group and only if delegable', () => {
    const grants = effectiveGrants(
      [],
      [
        { delegationId: 'd1', permission: 'attendance.mark', groupId: S6A },
        { delegationId: 'd2', permission: 'fees.refund', groupId: S6A },
      ],
    );
    expect(grants).toHaveLength(1);
    expect(can(grants, 'attendance.mark', section(S6A), nobody)).toBe(true);
    expect(can(grants, 'attendance.mark', section(S6B), nobody)).toBe(false);
  });
});

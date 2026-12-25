import { z } from '@edusaas/config';
import type { Scope } from '@edusaas/permissions';
import { uuid } from '../common/validation';

/** API shape of a scope, for example { "type": "group", "groupId": "…" }. */
export const scopeInput = z.discriminatedUnion('type', [
  z.object({ type: z.literal('tenant') }),
  z.object({ type: z.literal('branch_set'), branchIds: z.array(uuid).min(1).max(100) }),
  z.object({ type: z.literal('branch'), branchId: uuid }),
  z.object({ type: z.literal('department'), departmentId: uuid }),
  z.object({ type: z.literal('group'), groupId: uuid }),
  z.object({ type: z.literal('subject_in_group'), groupId: uuid, subjectId: uuid }),
  z.object({ type: z.literal('self') }),
  z.object({ type: z.literal('linked_children') }),
]);

export const toScope = (s: z.infer<typeof scopeInput>): Scope => s as Scope;

import { groupDisplayName, type GroupKind, type Terminology } from '@edusaas/domain';
import type { Target } from '@edusaas/permissions';
import type { TenantTrx } from '../tenancy/tenant-db.service';

export interface GroupNode {
  id: string;
  branch_id: string;
  parent_id: string | null;
  department_id: string | null;
  academic_year_id: string | null;
  kind: GroupKind;
  name: string;
  code: string | null;
  capacity: number | null;
  room_id: string | null;
  sort_order: number;
  archived_at: Date | null;
}

/**
 * All of a tenant's groups in memory, for display names ("Class 6 Section A") and
 * authorisation targets without one query per row. Tenants have hundreds of groups,
 * not millions, so this is cheap.
 */
export class GroupTree {
  private readonly byId: Map<string, GroupNode>;
  private readonly chains = new Map<string, GroupNode[]>();

  constructor(
    readonly groups: GroupNode[],
    private readonly terms: Terminology,
  ) {
    this.byId = new Map(groups.map((g) => [g.id, g]));
  }

  static async load(trx: TenantTrx, terms: Terminology): Promise<GroupTree> {
    const rows = await trx
      .selectFrom('app.academic_group')
      .select([
        'id',
        'branch_id',
        'parent_id',
        'department_id',
        'academic_year_id',
        'kind',
        'name',
        'code',
        'capacity',
        'room_id',
        'sort_order',
        'archived_at',
      ])
      .orderBy('sort_order')
      .orderBy('name')
      .execute();
    return new GroupTree(rows as GroupNode[], terms);
  }

  get(id: string): GroupNode | undefined {
    return this.byId.get(id);
  }

  /** The group and its ancestors, top first. */
  chain(id: string): GroupNode[] {
    const hit = this.chains.get(id);
    if (hit) return hit;
    const out: GroupNode[] = [];
    for (
      let g = this.byId.get(id);
      g && out.length < 20;
      g = g.parent_id ? this.byId.get(g.parent_id) : undefined
    )
      out.unshift(g);
    this.chains.set(id, out);
    return out;
  }

  displayName(id: string): string {
    return groupDisplayName(this.chain(id), this.terms);
  }

  /** The same target groupTarget() builds, from memory. */
  target(id: string): Target {
    const chain = this.chain(id);
    const g = this.byId.get(id);
    return {
      branchId: g?.branch_id,
      groupIds: chain.map((c) => c.id).reverse(),
      departmentIds: [
        ...new Set(chain.map((c) => c.department_id).filter((d): d is string => !!d)),
      ],
    };
  }

  /** The group and everything under it. */
  descendants(id: string): string[] {
    const out = [id];
    for (let i = 0; i < out.length; i++)
      for (const g of this.groups) if (g.parent_id === out[i]) out.push(g.id);
    return out;
  }

  view(g: GroupNode) {
    return {
      id: g.id,
      branchId: g.branch_id,
      parentId: g.parent_id,
      departmentId: g.department_id,
      academicYearId: g.academic_year_id,
      kind: g.kind,
      name: g.name,
      code: g.code,
      capacity: g.capacity,
      roomId: g.room_id,
      sortOrder: g.sort_order,
      archived: !!g.archived_at,
      displayName: this.displayName(g.id),
    };
  }
}

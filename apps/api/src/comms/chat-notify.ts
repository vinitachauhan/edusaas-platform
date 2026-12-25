import { sql } from 'kysely';
import type { NotificationsService } from '../notifications/notifications.service';
import type { TenantTrx } from '../tenancy/tenant-db.service';

export const NOTIFY_GAP_MS = 10 * 60_000;

export type Conversation = {
  id: string;
  student_id: string;
  staff_membership_id: string;
  guardian_id: string;
  guardian_membership_id: string;
  status: 'open' | 'closed';
  closed_reason: string | null;
  last_message_at: Date | null;
  staff_read_at: Date | null;
  guardian_read_at: Date | null;
  staff_notified_at: Date | null;
  guardian_notified_at: Date | null;
  reported: boolean;
};

/** Display names for the people and students in conversations. */
export async function chatNames(trx: TenantTrx, convs: Conversation[]) {
  const memberIds = [
    ...new Set(convs.flatMap((c) => [c.staff_membership_id, c.guardian_membership_id])),
  ];
  const studentIds = [...new Set(convs.map((c) => c.student_id))];
  const members = memberIds.length
    ? await trx
        .selectFrom('app.membership as m')
        .innerJoin('identity.user_account as u', 'u.id', 'm.user_id')
        .leftJoin('app.staff as s', 's.membership_id', 'm.id')
        .leftJoin('app.guardian as g', 'g.membership_id', 'm.id')
        .select([
          'm.id',
          sql<string>`coalesce(s.full_name, g.full_name, u.display_name)`.as('name'),
        ])
        .where('m.id', 'in', memberIds)
        .execute()
    : [];
  const students = studentIds.length
    ? await trx
        .selectFrom('app.student')
        .select(['id', 'full_name'])
        .where('id', 'in', studentIds)
        .execute()
    : [];
  return {
    member: new Map(members.map((m) => [m.id, m.name])),
    student: new Map(students.map((s) => [s.id, s.full_name])),
  };
}
/** In-app and push to the other side, at most once every 10 minutes per conversation. */
export async function notifyChat(
  notifications: NotificationsService,
  trx: TenantTrx,
  tenantId: string,
  c: Conversation,
  from: 'staff' | 'guardian',
  now: Date,
) {
  const last = from === 'staff' ? c.guardian_notified_at : c.staff_notified_at;
  if (last && now.getTime() - last.getTime() < NOTIFY_GAP_MS) return;
  const names = await chatNames(trx, [c]);
  const to = from === 'staff' ? c.guardian_membership_id : c.staff_membership_id;
  await notifications.queueForMembers(trx, tenantId, [
    {
      membershipId: to,
      guardianId: from === 'staff' ? c.guardian_id : null,
      studentId: c.student_id,
      kind: 'chat_message',
      params: {
        from:
          names.member.get(from === 'staff' ? c.staff_membership_id : c.guardian_membership_id) ??
          '',
        student: (names.student.get(c.student_id) ?? '').split(/\s+/)[0] ?? '',
        conversationId: c.id,
      },
      dedupeKey: `chat:${c.id}:${Math.floor(now.getTime() / NOTIFY_GAP_MS)}`,
      channels: ['in_app', 'push'],
    },
  ]);
  await trx
    .updateTable('app.conversation')
    .set(
      from === 'staff'
        ? { guardian_notified_at: now }
        : { staff_notified_at: now, staff_notify_due_at: null },
    )
    .where('id', '=', c.id)
    .execute();
}

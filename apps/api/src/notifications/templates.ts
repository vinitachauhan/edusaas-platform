/**
 * Message text (ADR 0011 §4): one English template per message, rendered for each
 * channel. SMS text stays inside GSM-7 where it can, so it costs one segment; an
 * organisation's DLT registration must match the `sms` text exactly. Push carries
 * no marks, amounts or message text, because lock screens show it.
 */
export const TEMPLATES = [
  'login_otp',
  'member_invited',
  'signup_otp',
  'announcement',
  'data_request_update',
  'privacy_request_update',
  'attendance_alert',
  'attendance_corrected',
  'fee_reminder',
  'fee_receipt',
  'notice',
  'class_post',
  'chat_message',
  'assignment_published',
  'assignment_graded',
  'assignment_returned',
  'ptm_booked',
  'ptm_reminder',
  'service_task_assigned',
  'credits_low',
  'report_paused',
  'scheduled_report',
  'recording_expiring',
  'recording_failed',
  'leave_requested',
  'leave_decided',
  'payslip_ready',
  'cover_needed',
  'bus_approaching',
  'bus_boarding',
  'hostel_absent',
  'canteen_low_balance',
  'canteen_purchase',
  'canteen_topup',
] as const;
export type Template = (typeof TEMPLATES)[number];

export interface Rendered {
  subject: string;
  text: string;
  sms: string;
  push: { title: string; body: string };
  /** Body variables of the approved WhatsApp template, in order. */
  whatsapp: string[];
  /** Where the in-app notification and push open. */
  link: string;
}

type P = Record<string, string>;
const v = (p: P, k: string) => p[k] ?? '';
const org = (p: P) => v(p, 'organisation') || 'EduSaaS';
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}...` : s);

function make(
  subject: string,
  text: string,
  opts: { sms?: string; push?: string; whatsapp?: string[]; link?: string; title?: string } = {},
): Rendered {
  return {
    subject,
    text,
    sms: opts.sms ?? text,
    push: { title: opts.title ?? subject, body: opts.push ?? '' },
    whatsapp: opts.whatsapp ?? [],
    link: opts.link ?? '/notifications',
  };
}

const RENDER: Record<Template, (p: P) => Rendered> = {
  login_otp: (p) =>
    make(
      'Your sign-in code',
      `Your EduSaaS sign-in code is ${v(p, 'code')}. It expires in 10 minutes.`,
      {
        whatsapp: [v(p, 'code')],
      },
    ),
  signup_otp: (p) =>
    make(
      'Your sign-up code',
      `Your EduSaaS sign-up code is ${v(p, 'code')}. It expires in 10 minutes.`,
      {
        whatsapp: [v(p, 'code')],
      },
    ),
  member_invited: (p) =>
    make(
      `You are invited to ${org(p)}`,
      `Hello ${v(p, 'name')}, you have been added to ${org(p)} on EduSaaS. Sign in with this email or phone to get started.`,
      {
        sms: `${clip(org(p), 40)} added you on EduSaaS. Sign in with this number to start.`,
        whatsapp: [v(p, 'name'), org(p)],
      },
    ),
  announcement: (p) =>
    make(v(p, 'title'), `Hello ${v(p, 'name')},\n\n${v(p, 'body')}`, {
      sms: `EduSaaS: ${clip(v(p, 'title'), 120)}`,
      whatsapp: [v(p, 'title')],
    }),
  data_request_update: (p) =>
    make(
      'Your data request',
      `Hello ${v(p, 'name')}, there is an update on your organisation's data request (${v(p, 'event')}). Sign in to see it.`,
      { sms: 'EduSaaS: there is an update on your data request. Sign in to see it.' },
    ),
  privacy_request_update: (p) =>
    make(
      `Privacy request ${v(p, 'number')}`,
      `Your privacy request ${v(p, 'number')} (${v(p, 'kind')}) is now ${v(p, 'status') || 'received'}.`,
      { whatsapp: [v(p, 'number'), v(p, 'status') || 'received'] },
    ),
  attendance_alert: (p) =>
    make(
      `${v(p, 'student')} marked ${v(p, 'status')}`,
      `${org(p)}: ${v(p, 'student')} was marked ${v(p, 'status')} on ${v(p, 'date')}${p.period ? ` (${p.period}${p.subject ? `, ${p.subject}` : ''})` : ''}.`,
      {
        title: 'Attendance',
        push: `${v(p, 'student')} was marked ${v(p, 'status')} today.`,
        whatsapp: [v(p, 'student'), v(p, 'status'), v(p, 'date')],
        link: '/attendance/mine',
      },
    ),
  attendance_corrected: (p) =>
    make(
      `Attendance corrected for ${v(p, 'student')}`,
      `${org(p)}: ${v(p, 'student')}'s attendance on ${v(p, 'date')} was corrected; they were not ${v(p, 'status')}.`,
      {
        title: 'Attendance corrected',
        push: `${v(p, 'student')}'s attendance was corrected.`,
        whatsapp: [v(p, 'student'), v(p, 'date')],
        link: '/attendance/mine',
      },
    ),
  fee_reminder: (p) =>
    make(
      `Fees ${p.overdue === 'yes' ? 'overdue' : 'due'}: ${v(p, 'title')}`,
      `${org(p)}: ${v(p, 'title')} for ${v(p, 'student')}, ${v(p, 'amount')}, ${p.overdue === 'yes' ? 'was due' : 'is due'} on ${v(p, 'dueOn')}. Pay in the app or at the office.`,
      {
        title: 'Fees',
        push: `A fee payment for ${v(p, 'student')} is ${p.overdue === 'yes' ? 'overdue' : 'due'}.`,
        whatsapp: [v(p, 'student'), v(p, 'title'), v(p, 'amount'), v(p, 'dueOn')],
        link: '/fees/mine',
      },
    ),
  fee_receipt: (p) =>
    make(
      `Receipt ${v(p, 'receipt')}`,
      `${org(p)}: received ${v(p, 'amount')} for ${v(p, 'student')} on ${v(p, 'date')}. Receipt ${v(p, 'receipt')}.`,
      {
        title: 'Payment received',
        push: `Payment received for ${v(p, 'student')}.`,
        whatsapp: [v(p, 'amount'), v(p, 'student'), v(p, 'receipt')],
        link: '/fees/mine',
      },
    ),
  notice: (p) =>
    make(
      v(p, 'title'),
      `${org(p)} posted a notice: ${v(p, 'title')}\n\n${v(p, 'body')}\n\nFrom ${v(p, 'author')}.`,
      {
        title: org(p),
        sms: `${clip(org(p), 40)}: new notice "${clip(v(p, 'title'), 60)}". Open the app to read it.`,
        push: `New notice: ${clip(v(p, 'title'), 80)}`,
        whatsapp: [org(p), v(p, 'title')],
        link: `/notices/view?id=${v(p, 'noticeId')}`,
      },
    ),
  class_post: (p) =>
    make(`New post in ${v(p, 'group')}`, `${v(p, 'author')} posted in ${v(p, 'group')}.`, {
      push: `${v(p, 'author')} posted in ${v(p, 'group')}.`,
      link: `/notices/feed?group=${v(p, 'groupId')}`,
    }),
  chat_message: (p) =>
    make(
      `New message from ${v(p, 'from')}`,
      `${v(p, 'from')} sent you a message about ${v(p, 'student')}.`,
      {
        title: 'New message',
        push: `${v(p, 'from')} sent you a message.`,
        link: `/messages/thread?id=${v(p, 'conversationId')}`,
      },
    ),
  assignment_published: (p) =>
    make(
      `Homework: ${v(p, 'title')}`,
      `${v(p, 'subject')}: "${v(p, 'title')}" is due ${v(p, 'due')}.`,
      {
        title: 'New homework',
        push: `${v(p, 'subject')}: due ${v(p, 'due')}`,
        whatsapp: [v(p, 'subject'), v(p, 'title'), v(p, 'due')],
        link: `/homework/view?id=${v(p, 'assignmentId')}`,
      },
    ),
  assignment_graded: (p) =>
    make(
      `Homework graded: ${v(p, 'title')}`,
      `"${v(p, 'title')}" (${v(p, 'subject')}) has been graded.`,
      {
        title: 'Homework graded',
        push: `${v(p, 'subject')} homework has been graded.`,
        link: `/homework/view?id=${v(p, 'assignmentId')}`,
      },
    ),
  assignment_returned: (p) =>
    make(
      `Homework returned: ${v(p, 'title')}`,
      `"${v(p, 'title')}" (${v(p, 'subject')}) was returned for redoing.`,
      {
        title: 'Homework returned',
        push: `${v(p, 'subject')} homework was returned for redoing.`,
        link: `/homework/view?id=${v(p, 'assignmentId')}`,
      },
    ),
  ptm_booked: (p) =>
    make(
      `PTM booked: ${v(p, 'time')}`,
      `${org(p)}: your meeting with ${v(p, 'teacher')} about ${v(p, 'student')} is booked for ${v(p, 'time')}.`,
      {
        title: 'Meeting booked',
        push: `Meeting with ${v(p, 'teacher')} at ${v(p, 'time')}.`,
        whatsapp: [v(p, 'teacher'), v(p, 'student'), v(p, 'time')],
        link: `/calendar/ptm?id=${v(p, 'eventId')}`,
      },
    ),
  ptm_reminder: (p) =>
    make(
      `Reminder: PTM ${v(p, 'time')}`,
      `${org(p)}: reminder of your meeting with ${v(p, 'teacher')} about ${v(p, 'student')} at ${v(p, 'time')}.`,
      {
        title: 'Meeting tomorrow',
        push: `Meeting with ${v(p, 'teacher')} at ${v(p, 'time')}.`,
        whatsapp: [v(p, 'teacher'), v(p, 'student'), v(p, 'time')],
        link: `/calendar/ptm?id=${v(p, 'eventId')}`,
      },
    ),
  service_task_assigned: (p) =>
    make(
      `Task: ${v(p, 'title')}`,
      `You have a new task: ${v(p, 'title')}${p.location ? ` at ${p.location}` : ''}.`,
      {
        title: 'New task',
        push: clip(v(p, 'title'), 100),
        link: `/operations/task?id=${v(p, 'taskId')}`,
      },
    ),
  credits_low: (p) =>
    make(
      `${v(p, 'channel')} credits are running low`,
      `${org(p)} has ${v(p, 'balance')} ${v(p, 'channel')} credits left. Buy more on the billing page so messages keep going.`,
      {
        title: 'Credits running low',
        push: `${v(p, 'balance')} ${v(p, 'channel')} credits left.`,
        link: '/messaging',
      },
    ),
  recording_expiring: (p) =>
    make(
      `Class recording from ${v(p, 'date')} will be deleted on ${v(p, 'deleteOn')}`,
      `The recording of the class on ${v(p, 'date')} at ${org(p)} will be deleted on ${v(p, 'deleteOn')}. Download it before then if you want to keep it, or ask your administrator about longer retention.`,
      {
        title: 'Recording will be deleted soon',
        push: `Recording from ${v(p, 'date')} goes on ${v(p, 'deleteOn')}.`,
        link: `/live/watch?id=${v(p, 'sessionId')}`,
      },
    ),
  recording_failed: (p) =>
    make(
      `A class recording needs attention (${v(p, 'date')})`,
      `The ${v(p, 'track')} track of the class on ${v(p, 'date')} at ${org(p)} did not pass the quality check. The original recording is kept. Open it to try again.`,
      {
        title: 'Recording needs attention',
        push: `The ${v(p, 'track')} track from ${v(p, 'date')} did not pass the check.`,
        link: `/live/watch?id=${v(p, 'sessionId')}`,
      },
    ),
  leave_requested: (p) =>
    make(
      `Leave request from ${v(p, 'staff')}`,
      `${v(p, 'staff')} asked for ${v(p, 'type')} leave from ${v(p, 'from')} to ${v(p, 'to')} (${v(p, 'days')} working days) at ${org(p)}. Open it to approve or reject.`,
      {
        title: 'Leave request',
        push: `${v(p, 'staff')}: ${v(p, 'type')} leave, ${v(p, 'from')} to ${v(p, 'to')}.`,
        link: '/hr/leave',
      },
    ),
  leave_decided: (p) =>
    make(
      `Your leave request was ${v(p, 'decision')}`,
      `Your ${v(p, 'type')} leave from ${v(p, 'from')} to ${v(p, 'to')} at ${org(p)} was ${v(p, 'decision')}.`,
      {
        title: `Leave ${v(p, 'decision')}`,
        push: `${v(p, 'type')} leave, ${v(p, 'from')} to ${v(p, 'to')}: ${v(p, 'decision')}.`,
        link: '/hr',
      },
    ),
  payslip_ready: (p) =>
    make(
      `Your payslip for ${v(p, 'period')} is ready`,
      `Your payslip for ${v(p, 'period')} from ${org(p)} is ready to view in the app.`,
      {
        title: 'Payslip ready',
        push: `Your payslip for ${v(p, 'period')} is ready.`,
        link: '/hr',
      },
    ),
  cover_needed: (p) =>
    make(
      `Cover needed: ${v(p, 'staff')} is on leave`,
      `${v(p, 'staff')} is on approved leave from ${v(p, 'from')} to ${v(p, 'to')} at ${org(p)} and has lessons in that time. Open substitutions to arrange cover.`,
      {
        title: 'Cover needed',
        push: `${v(p, 'staff')} is on leave ${v(p, 'from')} to ${v(p, 'to')}: lessons need cover.`,
        link: '/timetable/substitutions',
      },
    ),
  bus_approaching: (p) =>
    make(
      `The bus is approaching ${v(p, 'stop')}`,
      `${v(p, 'route')} (${v(p, 'direction')}) has reached ${v(p, 'previous')} and is heading to ${v(p, 'stop')}, ${v(p, 'student')}'s stop. ${org(p)}.`,
      {
        title: 'Bus approaching',
        push: `${v(p, 'route')} is heading to ${v(p, 'stop')} now.`,
        link: '/transport',
      },
    ),
  bus_boarding: (p) =>
    make(
      `${v(p, 'student')} ${v(p, 'event')} at ${v(p, 'stop')}`,
      `${v(p, 'student')} ${v(p, 'event')} at ${v(p, 'stop')} on ${v(p, 'route')} at ${v(p, 'time')}. ${org(p)}.`,
      {
        title: 'Bus update',
        push: `${v(p, 'student')} ${v(p, 'event')} at ${v(p, 'stop')} (${v(p, 'time')}).`,
        link: '/transport',
      },
    ),
  hostel_absent: (p) =>
    make(
      `${v(p, 'student')} was absent at hostel roll call`,
      `${v(p, 'student')} was marked absent at the ${v(p, 'session')} roll call of ${v(p, 'hostel')} on ${v(p, 'date')}. Please contact ${org(p)} if this is unexpected.`,
      {
        title: 'Hostel roll call',
        push: `${v(p, 'student')} was absent at the ${v(p, 'session')} roll call (${v(p, 'date')}).`,
        link: '/hostel',
      },
    ),
  canteen_low_balance: (p) =>
    make(
      `Canteen balance low for ${v(p, 'student')}`,
      `${v(p, 'student')}'s canteen wallet at ${org(p)} is down to ${v(p, 'balance')}. Top it up in the app or at the office.`,
      {
        title: 'Canteen balance low',
        push: `${v(p, 'student')}'s canteen balance is ${v(p, 'balance')}.`,
        link: '/canteen/mine',
      },
    ),
  canteen_purchase: (p) =>
    make(
      `${v(p, 'student')} bought ${v(p, 'amount')} at the canteen`,
      `${v(p, 'student')} bought ${v(p, 'items')} for ${v(p, 'amount')} at the ${org(p)} canteen at ${v(p, 'time')}. Balance: ${v(p, 'balance')}.`,
      {
        title: 'Canteen purchase',
        push: `${v(p, 'student')}: ${v(p, 'amount')} at the canteen. Balance ${v(p, 'balance')}.`,
        link: '/canteen/mine',
      },
    ),
  canteen_topup: (p) =>
    make(
      `Canteen top-up of ${v(p, 'amount')} received`,
      `${org(p)} received ${v(p, 'amount')} for ${v(p, 'student')}'s canteen wallet (receipt ${v(p, 'receipt')}). Balance: ${v(p, 'balance')}.`,
      {
        title: 'Canteen top-up',
        push: `${v(p, 'amount')} added to ${v(p, 'student')}'s canteen wallet.`,
        link: '/canteen/mine',
      },
    ),
  report_paused: (p) =>
    make(
      `Scheduled report paused: ${v(p, 'report')}`,
      `Your scheduled report "${v(p, 'report')}" was paused: ${v(p, 'reason')}`,
      { title: 'Report paused', push: `"${v(p, 'report')}" was paused.`, link: '/reports' },
    ),
  scheduled_report: (p) =>
    make(
      `${v(p, 'report')} - ${org(p)}`,
      `Attached is ${v(p, 'report')} for ${org(p)}, generated ${v(p, 'generated')}.\n\nYou receive this because ${v(p, 'owner')} scheduled it. Ask them to remove you, or sign in to change it.`,
      { link: '/reports' },
    ),
};

export function render(template: Template, params: P): Rendered {
  return RENDER[template](params);
}

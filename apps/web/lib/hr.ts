import { t } from '@edusaas/i18n';

/** HR and payroll shapes (ADR 0013), as the API returns them. */

export type DayStatus = 'present' | 'late' | 'half_day' | 'absent' | 'on_leave';

export interface Day {
  date: string;
  status: DayStatus;
  source: 'app' | 'manual' | 'leave' | 'device';
  checkInAt: string | null;
  checkOutAt: string | null;
  lateMinutes: number;
  workedMinutes: number | null;
  outsideGeofence: boolean;
  distanceM: number | null;
  note: string | null;
}

export interface Summary {
  present: number;
  late: number;
  halfDay: number;
  absent: number;
  onLeave: number;
  lateMinutes: number;
}

export interface Balance {
  typeId: string;
  code: string;
  name: string;
  paid: boolean;
  allowHalfDay: boolean;
  granted: number | null;
  carried: number | null;
  adjusted: number | null;
  used: number | null;
  pending: number;
  available: number | null;
}

export interface LeaveRequestRow {
  id: string;
  type: string;
  startsOn: string;
  endsOn: string;
  halfDay: boolean;
  days: number;
  status: 'pending' | 'approved' | 'rejected' | 'cancelled';
  reason: string | null;
  decisionNote: string | null;
}

export interface Appraisal {
  id: string;
  period: string;
  reviewer: string;
  rating: number | null;
  strengths: string | null;
  improvements: string | null;
  goals: string | null;
  status: 'draft' | 'shared' | 'acknowledged';
  sharedAt: string | null;
  acknowledgedAt: string | null;
  staffComment: string | null;
}

export interface MyHr {
  staff: { id: string; name: string; designation: string | null };
  today: { date: string; record: Day | null; canCheckIn: boolean; canCheckOut: boolean };
  shift: { name: string; startsAt: string; endsAt: string; graceMinutes: number } | null;
  geofence: { mode: 'flag' | 'require'; radiusM: number } | null;
  month: { period: string; days: Day[]; summary: Summary };
  balances: Balance[];
  leaveYearStart: string;
  requests: LeaveRequestRow[];
  appraisals: Appraisal[];
}

export interface PayslipRow {
  id: string;
  period: string;
  status: 'draft' | 'final' | 'void';
  currency: string;
  grossMinor: number;
  netMinor: number;
}

export interface PayslipLine {
  code: string;
  name: string;
  kind: 'earning' | 'deduction' | 'statutory' | 'employer';
  amountMinor: number;
  fullMinor?: number;
}

export interface Payslip {
  id: string;
  runId: string;
  period: string;
  status: 'draft' | 'final' | 'void';
  currency: string;
  staff: { id: string; name: string; employeeNo: string | null; designation: string | null };
  days: { inPeriod: number; employed: number; payable: number; lop: number };
  lines: PayslipLine[];
  grossMinor: number;
  statutoryMinor: number;
  otherDeductionsMinor: number;
  netMinor: number;
  employerMinor: number;
  provider: string;
  payout: { status: string; paidAt: string | null } | null;
}

export type RunStatus =
  'draft' | 'computing' | 'computed' | 'approved' | 'paying' | 'paid' | 'cancelled';

export interface RunSummary {
  id: string;
  period: string;
  branchId: string | null;
  branchName: string | null;
  currency: string;
  status: RunStatus;
  provider: string | null;
  staffCount: number;
  grossMinor: number;
  statutoryMinor: number;
  otherDeductionsMinor: number;
  netMinor: number;
  employerMinor: number;
  exceptionCount: number;
  payMode: 'bypass' | 'platform' | null;
  computedAt: string | null;
  approvedAt: string | null;
  paidAt: string | null;
}

export const statusLabel = (s: DayStatus) => t(`hr.st.${s}` as 'hr.st.present');
export const leaveLabel = (s: LeaveRequestRow['status']) => t(`hr.lv.${s}` as 'hr.lv.pending');
export const runLabel = (s: RunStatus) => t(`payroll.rs.${s}` as 'payroll.rs.draft');

export const clock = (iso: string | null) =>
  iso ? new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) : '–';

export const hours = (minutes: number | null) =>
  minutes === null ? '–' : `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;

/** The device's position, or null when the person declines or it times out. */
export function currentPosition(): Promise<{
  latitude: number;
  longitude: number;
  accuracyM: number;
} | null> {
  if (typeof navigator === 'undefined' || !navigator.geolocation) return Promise.resolve(null);
  return new Promise((resolve) =>
    navigator.geolocation.getCurrentPosition(
      (p) =>
        resolve({
          latitude: p.coords.latitude,
          longitude: p.coords.longitude,
          accuracyM: Math.min(p.coords.accuracy, 100_000),
        }),
      () => resolve(null),
      { enableHighAccuracy: true, timeout: 10_000, maximumAge: 30_000 },
    ),
  );
}

export const tableStyle = { width: '100%', borderCollapse: 'collapse' as const };
export const cellStyle = {
  textAlign: 'left' as const,
  padding: '6px 8px',
  borderBottom: '1px solid var(--eds-color-border)',
  verticalAlign: 'top' as const,
};

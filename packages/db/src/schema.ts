import type { ColumnType, Generated } from 'kysely';

/**
 * Typed table map for the regional database (migrations/region).
 * Hand-written to match the migrations; replace with kysely-codegen output once
 * the schema grows (the shape is the same).
 */
/** Insert may omit it (database default); reads are Date. */
type Timestamp = ColumnType<Date, Date | string | undefined, Date | string>;
type CreatedAt = ColumnType<Date, never, never>;
type Id = Generated<string>;

export interface UserAccountTable {
  id: Id;
  person_id: string;
  display_name: string;
  email: string | null;
  email_verified_at: Timestamp | null;
  phone: string | null;
  phone_verified_at: Timestamp | null;
  password_hash: string | null;
  is_home_region: Generated<boolean>;
  status: Generated<'active' | 'locked' | 'disabled'>;
  created_at: CreatedAt;
  updated_at: Timestamp;
}

export interface MfaFactorTable {
  id: Id;
  user_id: string;
  kind: 'totp';
  secret_encrypted: string;
  confirmed_at: Timestamp | null;
  last_used_step: ColumnType<string | null, number | null, number | null>;
  created_at: CreatedAt;
}

export interface SessionTable {
  id: Id;
  user_id: string;
  token_hash: string;
  amr: string[];
  mfa_verified_at: Timestamp | null;
  user_agent: string | null;
  ip: string | null;
  created_at: CreatedAt;
  last_seen_at: Timestamp;
  expires_at: Timestamp;
  revoked_at: Timestamp | null;
  /** Impersonation sessions (ADR 0004): all four are set together. */
  impersonation_id: string | null;
  impersonator_staff_id: string | null;
  impersonator_name: string | null;
  impersonation_ticket: string | null;
  restricted_tenant_id: string | null;
}

export interface PasskeyTable {
  id: Id;
  user_id: string;
  credential_id: string;
  public_key: Buffer;
  counter: ColumnType<string, number | string | undefined, number | string>;
  transports: Generated<string[]>;
  name: Generated<string>;
  created_at: CreatedAt;
  last_used_at: Timestamp | null;
}

export interface RecoveryCodeTable {
  user_id: string;
  code_hash: string;
  used_at: Timestamp | null;
  created_at: CreatedAt;
}

export interface WebauthnChallengeTable {
  id: Id;
  user_id: string;
  purpose: 'register' | 'authenticate';
  challenge: string;
  mfa_challenge_id: string | null;
  expires_at: Timestamp;
  consumed_at: Timestamp | null;
  created_at: CreatedAt;
}

export interface MfaChallengeTable {
  id: Id;
  user_id: string;
  token_hash: string;
  amr: string[];
  attempts: Generated<number>;
  expires_at: Timestamp;
  consumed_at: Timestamp | null;
  created_at: CreatedAt;
}

export interface OtpChallengeTable {
  id: Id;
  user_id: string;
  purpose: 'login';
  channel: 'sms' | 'email';
  code_hash: string;
  attempts: Generated<number>;
  expires_at: Timestamp;
  consumed_at: Timestamp | null;
  created_at: CreatedAt;
}

export interface SignupChallengeTable {
  id: Id;
  identifier_kind: 'email' | 'phone';
  identifier_value: string;
  code_hash: string;
  attempts: Generated<number>;
  expires_at: Timestamp;
  consumed_at: Timestamp | null;
  created_at: CreatedAt;
}

export interface UsedAssertionTable {
  jti: string;
  expires_at: Timestamp;
}

export interface SecurityEventTable {
  id: ColumnType<string, never, never>;
  user_id: string | null;
  event: string;
  ip: string | null;
  user_agent: string | null;
  metadata: Generated<unknown>;
  occurred_at: CreatedAt;
}

export type OrgTypeValue = 'school' | 'college' | 'coaching' | 'tuition' | 'individual';
export type ScopeTypeValue =
  | 'tenant'
  | 'branch_set'
  | 'branch'
  | 'department'
  | 'group'
  | 'subject_in_group'
  | 'self'
  | 'linked_children';

export interface TenantTable {
  tenant_id: string;
  name: string;
  subdomain: string;
  org_type: OrgTypeValue;
  country: string;
  timezone: string;
  currency: string;
  locale: Generated<string>;
  subscription_state: Generated<string>;
  enabled_modules: string[] | null;
  state_before_suspension: string | null;
  plan_key: string | null;
  features: string[] | null;
  /** { students, staff, branches, storage_gb }: number or null (unlimited). */
  limits: Record<string, number | null> | null;
  trial_ends_at: Timestamp | null;
  upgrade_required: Generated<boolean>;
  entitlements_version: ColumnType<string, number | string | undefined, number | string>;
  privacy_due_days: Generated<number>;
  /** Overrides of the org type's terminology (ADR 0007 §1). */
  terminology: Generated<Record<string, unknown>>;
  /** When default certificate templates and consent purposes were created. */
  people_defaults_at: Timestamp | null;
  /** HMAC key for signed ID-card QR codes (ADR 0008 §7). */
  scan_secret: Generated<Buffer>;
  created_at: CreatedAt;
  updated_at: Timestamp;
}

export interface BranchTable {
  id: Id;
  tenant_id: string;
  name: string;
  code: string | null;
  address: string | null;
  phone: string | null;
  /** ISO weekdays, 1 = Monday. */
  working_days: Generated<number[]>;
  archived_at: Timestamp | null;
  created_at: CreatedAt;
}

export interface DepartmentTable {
  id: Id;
  tenant_id: string;
  branch_id: string;
  name: string;
  created_at: CreatedAt;
}

export interface AcademicGroupTable {
  id: Id;
  tenant_id: string;
  branch_id: string;
  parent_id: string | null;
  department_id: string | null;
  kind: GroupKindValue;
  name: string;
  academic_year_id: string | null;
  code: string | null;
  capacity: number | null;
  room_id: string | null;
  sort_order: Generated<number>;
  archived_at: Timestamp | null;
  created_at: CreatedAt;
}

export type GroupKindValue =
  'class' | 'section' | 'department_programme' | 'programme' | 'semester' | 'course' | 'batch';

export interface SubjectTable {
  id: Id;
  tenant_id: string;
  department_id: string | null;
  name: string;
  code: string | null;
  created_at: CreatedAt;
}

export interface MembershipTable {
  id: Id;
  tenant_id: string;
  user_id: string;
  status: Generated<'invited' | 'active' | 'suspended'>;
  created_at: CreatedAt;
}

export interface StudentTable {
  id: Id;
  tenant_id: string;
  branch_id: string;
  group_id: string;
  membership_id: string | null;
  full_name: string;
  admission_no: string | null;
  date_of_birth: DateOnly | null;
  gender: Gender | null;
  status: Generated<StudentStatus>;
  admitted_on: DateOnly | null;
  roll_no: string | null;
  email: string | null;
  phone: string | null;
  address: string | null;
  blood_group: string | null;
  medical_notes: string | null;
  /** Phase 14: checked at the canteen counter (packages/domain/src/canteen.ts). */
  allergies: ColumnType<string[], string[] | undefined, string[]>;
  diets: ColumnType<string[], string[] | undefined, string[]>;
  left_on: DateOnly | null;
  leaving_reason: string | null;
  created_at: CreatedAt;
  updated_at: Timestamp;
}

/** A `date` column: read as 'YYYY-MM-DD' (the pool parses dates as text). */
type DateOnly = ColumnType<string, string | undefined, string>;
export type Gender = 'female' | 'male' | 'other' | 'undisclosed';
export type StudentStatus = 'active' | 'left' | 'graduated' | 'transferred';
export type Relationship = 'mother' | 'father' | 'guardian' | 'grandparent' | 'sibling' | 'other';

export interface GuardianLinkTable {
  tenant_id: string;
  student_id: string;
  guardian_membership_id: string;
  relationship: Generated<string>;
  created_at: CreatedAt;
}

export interface RoleTable {
  id: Id;
  tenant_id: string;
  template_key: string | null;
  name: string;
  description: Generated<string>;
  default_scope: ScopeTypeValue;
  allowed_scopes: ScopeTypeValue[];
  requires_mfa: Generated<boolean>;
  enabled: Generated<boolean>;
  created_at: CreatedAt;
  updated_at: Timestamp;
}

export interface RolePermissionTable {
  tenant_id: string;
  role_id: string;
  permission_key: string;
}

export interface RoleAssignmentTable {
  id: Id;
  tenant_id: string;
  membership_id: string;
  role_id: string;
  scope_type: ScopeTypeValue;
  branch_id: string | null;
  branch_ids: string[] | null;
  department_id: string | null;
  group_id: string | null;
  subject_id: string | null;
  created_by_membership_id: string | null;
  created_at: CreatedAt;
}

export interface DelegatedGrantTable {
  id: Id;
  tenant_id: string;
  group_id: string;
  grantor_membership_id: string;
  grantee_membership_id: string;
  permission_key: string;
  created_at: CreatedAt;
  revoked_at: Timestamp | null;
  revoked_by_membership_id: string | null;
}

export interface AuditLogTable {
  id: ColumnType<string, never, never>;
  tenant_id: string;
  seq: ColumnType<string, never, never>;
  occurred_at: ColumnType<Date, never, never>;
  actor_type: 'user' | 'impersonation' | 'system' | 'platform' | 'device' | 'api_key';
  actor_user_id: string | null;
  actor_membership_id: string | null;
  action: string;
  target_type: string | null;
  target_id: string | null;
  metadata: unknown;
  ip: string | null;
  prev_hash: Buffer | null;
  hash: Buffer;
}

export type DataJobKind =
  | 'tenant_export'
  | 'person_export'
  | 'tenant_deletion'
  | 'import'
  | 'results_compute'
  | 'report_cards'
  | 'payroll_compute';
export type DataJobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface DataJobTable {
  id: Id;
  tenant_id: string;
  kind: DataJobKind;
  status: Generated<DataJobStatus>;
  params: Generated<Record<string, unknown>>;
  requested_by_user_id: string | null;
  control_request_id: string | null;
  privacy_request_id: string | null;
  attempts: Generated<number>;
  run_after: Timestamp;
  started_at: Timestamp | null;
  heartbeat_at: Timestamp | null;
  finished_at: Timestamp | null;
  error: string | null;
  result: Record<string, unknown> | null;
  file_key: string | null;
  file_expires_at: Timestamp | null;
  file_deleted_at: Timestamp | null;
  created_at: CreatedAt;
  updated_at: Timestamp;
}

export type PrivacyRequestKind = 'access' | 'correction' | 'erasure' | 'grievance' | 'nomination';
export type PrivacyRequestStatus = 'received' | 'in_progress' | 'completed' | 'rejected';

export interface PrivacyRequestTable {
  id: Id;
  tenant_id: string;
  number: ColumnType<string, never, never>;
  kind: PrivacyRequestKind;
  status: Generated<PrivacyRequestStatus>;
  channel: 'self_service' | 'staff_recorded' | 'forwarded';
  subject_user_id: string | null;
  subject_name: string;
  subject_contact: string | null;
  submitted_by_user_id: string | null;
  description: string;
  due_at: Timestamp;
  response: string | null;
  outcome: Generated<Record<string, unknown>>;
  control_request_id: string | null;
  data_job_id: string | null;
  completed_at: Timestamp | null;
  created_at: CreatedAt;
  updated_at: Timestamp;
}

export interface PrivacyRequestEventTable {
  id: ColumnType<string, never, never>;
  tenant_id: string;
  request_id: string;
  kind: string;
  actor_user_id: string | null;
  actor_type: Generated<string>;
  data: Generated<Record<string, unknown>>;
  at: Timestamp;
}

// ---------------------------------------------------------------- Phase 5 (ADR 0007)

export interface CounterTable {
  tenant_id: string;
  key: string;
  value: ColumnType<string, number | string | undefined, number | string>;
}

export interface AcademicYearTable {
  id: Id;
  tenant_id: string;
  name: string;
  starts_on: DateOnly;
  ends_on: DateOnly;
  is_current: Generated<boolean>;
  closed_at: Timestamp | null;
  created_at: CreatedAt;
  updated_at: Timestamp;
}

export interface TermTable {
  id: Id;
  tenant_id: string;
  academic_year_id: string;
  name: string;
  starts_on: DateOnly;
  ends_on: DateOnly;
  created_at: CreatedAt;
}

export type HolidayKind = 'holiday' | 'vacation' | 'extra_working_day';

export interface HolidayTable {
  id: Id;
  tenant_id: string;
  branch_id: string | null;
  name: string;
  kind: Generated<HolidayKind>;
  starts_on: DateOnly;
  ends_on: DateOnly;
  created_at: CreatedAt;
}

export interface RoomTable {
  id: Id;
  tenant_id: string;
  branch_id: string;
  name: string;
  code: string | null;
  kind: Generated<'classroom' | 'lab' | 'hall' | 'other'>;
  capacity: number | null;
  archived_at: Timestamp | null;
  created_at: CreatedAt;
}

export interface BellScheduleTable {
  id: Id;
  tenant_id: string;
  branch_id: string;
  name: string;
  days: Generated<number[]>;
  created_at: CreatedAt;
}

export interface PeriodTable {
  id: Id;
  tenant_id: string;
  bell_schedule_id: string;
  position: number;
  name: string;
  kind: Generated<'period' | 'break' | 'assembly'>;
  /** 'HH:MM:SS' */
  starts_at: string;
  ends_at: string;
}

export type EnrolmentStatus =
  'active' | 'promoted' | 'repeated' | 'left' | 'graduated' | 'transferred';

export interface StudentEnrolmentTable {
  id: Id;
  tenant_id: string;
  student_id: string;
  academic_year_id: string;
  group_id: string;
  roll_no: string | null;
  status: Generated<EnrolmentStatus>;
  started_on: DateOnly | null;
  ended_on: DateOnly | null;
  created_at: CreatedAt;
}

export interface GuardianTable {
  id: Id;
  tenant_id: string;
  full_name: string;
  phone: string | null;
  email: string | null;
  occupation: string | null;
  address: string | null;
  membership_id: string | null;
  created_at: CreatedAt;
  updated_at: Timestamp;
}

export interface StudentGuardianTable {
  tenant_id: string;
  student_id: string;
  guardian_id: string;
  relationship: Generated<Relationship>;
  is_primary: Generated<boolean>;
  emergency_contact: Generated<boolean>;
  created_at: CreatedAt;
}

export interface SiblingLinkTable {
  tenant_id: string;
  student_id: string;
  sibling_id: string;
  created_at: CreatedAt;
}

export interface StaffMemberTable {
  id: Id;
  tenant_id: string;
  branch_id: string;
  department_id: string | null;
  membership_id: string | null;
  full_name: string;
  employee_no: string | null;
  designation: string | null;
  email: string | null;
  phone: string | null;
  date_of_birth: DateOnly | null;
  gender: Gender | null;
  joined_on: DateOnly | null;
  qualifications: string | null;
  address: string | null;
  status: Generated<'active' | 'left'>;
  left_on: DateOnly | null;
  /** Phase 11: the shift used for late and half-day marks. */
  shift_id: Generated<string | null>;
  created_at: CreatedAt;
  updated_at: Timestamp;
}

export interface StaffSubjectTable {
  tenant_id: string;
  staff_id: string;
  subject_id: string;
}

export type DocumentCategory =
  | 'birth_certificate'
  | 'photo'
  | 'id_proof'
  | 'address_proof'
  | 'previous_marksheet'
  | 'transfer_certificate'
  | 'medical'
  | 'qualification'
  | 'consent_form'
  | 'other'
  // Phase 11 (ADR 0013 §6)
  | 'contract'
  | 'offer_letter'
  | 'experience_letter';

export interface DocumentTable {
  id: Id;
  tenant_id: string;
  student_id: string | null;
  staff_id: string | null;
  category: DocumentCategory;
  title: string;
  file_key: string;
  filename: string;
  content_type: string;
  size_bytes: number;
  uploaded_by_user_id: string | null;
  created_at: CreatedAt;
  deleted_at: Timestamp | null;
  /** Phase 11: a contract's end date, for the expiring-contracts list. */
  expires_on: Generated<string | null>;
}

export type AdmissionStage =
  'enquiry' | 'visit' | 'test' | 'offer' | 'admitted' | 'rejected' | 'withdrawn';
export type AdmissionSource = 'walk_in' | 'phone' | 'website' | 'referral' | 'event' | 'other';

export interface AdmissionEnquiryTable {
  id: Id;
  tenant_id: string;
  number: ColumnType<string, number | string, never>;
  branch_id: string;
  academic_year_id: string | null;
  group_id: string | null;
  child_name: string;
  date_of_birth: DateOnly | null;
  gender: Gender | null;
  guardian_name: string;
  guardian_phone: string | null;
  guardian_email: string | null;
  relationship: Generated<Relationship>;
  source: Generated<AdmissionSource>;
  stage: Generated<AdmissionStage>;
  assigned_to_membership_id: string | null;
  visit_at: Timestamp | null;
  test_at: Timestamp | null;
  test_score: ColumnType<string | null, number | string | null | undefined, number | string | null>;
  offer_expires_on: DateOnly | null;
  notes: string | null;
  student_id: string | null;
  created_by_user_id: string | null;
  created_at: CreatedAt;
  updated_at: Timestamp;
}

export interface AdmissionEventTable {
  id: ColumnType<string, never, never>;
  tenant_id: string;
  enquiry_id: string;
  from_stage: AdmissionStage | null;
  to_stage: AdmissionStage;
  note: string | null;
  actor_user_id: string | null;
  at: Timestamp;
}

export type CertificateKind = 'id_card' | 'transfer_certificate' | 'bonafide' | 'custom';

export interface CertificateTemplateTable {
  id: Id;
  tenant_id: string;
  kind: CertificateKind;
  name: string;
  title: string;
  body: string;
  archived_at: Timestamp | null;
  created_at: CreatedAt;
  updated_at: Timestamp;
}

export interface IssuedCertificateTable {
  id: Id;
  tenant_id: string;
  template_id: string;
  kind: CertificateKind;
  serial: string;
  student_id: string;
  title: string;
  body: string;
  data: Generated<Record<string, unknown>>;
  issued_by_user_id: string | null;
  issued_at: Timestamp;
  revoked_at: Timestamp | null;
  revoke_reason: string | null;
}

export interface ConsentPurposeTable {
  id: Id;
  tenant_id: string;
  key: string;
  title: string;
  description: string;
  version: Generated<number>;
  required: Generated<boolean>;
  archived_at: Timestamp | null;
  created_at: CreatedAt;
  updated_at: Timestamp;
}

export type ConsentStatus = 'given' | 'refused' | 'withdrawn';

export interface ConsentRecordTable {
  id: Id;
  tenant_id: string;
  purpose_id: string;
  purpose_version: number;
  student_id: string;
  status: ConsentStatus;
  given_by_name: string;
  relationship: Relationship | 'self';
  given_by_membership_id: string | null;
  method: 'online' | 'paper' | 'verbal';
  evidence_document_id: string | null;
  note: string | null;
  recorded_by_user_id: string | null;
  at: Timestamp;
}

// ------------------------------------------------------------------ Phase 6 (ADR 0008)

/** `time` columns come back as 'HH:MM:SS'. */
type TimeOfDay = ColumnType<string, string | undefined, string>;

export interface TimetableSlotTable {
  id: Id;
  tenant_id: string;
  branch_id: string;
  academic_year_id: string;
  group_id: string;
  period_id: string;
  weekday: number;
  subject_id: string;
  staff_id: string | null;
  room_id: string | null;
  created_at: CreatedAt;
  updated_at: Timestamp;
}

export interface SubstitutionTable {
  id: Id;
  tenant_id: string;
  slot_id: string;
  on_date: DateOnly;
  substitute_staff_id: string | null;
  cancelled: Generated<boolean>;
  reason: string | null;
  created_by_user_id: string | null;
  created_at: CreatedAt;
}

export type AttendanceStatus = 'present' | 'absent' | 'late' | 'half_day' | 'excused';
export type AttendanceSource =
  'manual' | 'scan' | 'offline' | 'approved_change' | 'live' | 'device';
export type AlertChannel = 'in_app' | 'push' | 'email' | 'sms' | 'whatsapp';

export interface AttendanceSettingTable {
  tenant_id: string;
  daily_lock_time: TimeOfDay;
  period_lock_minutes: Generated<number>;
  alert_statuses: Generated<AttendanceStatus[]>;
  alert_period_absence: Generated<boolean>;
  alert_channels: Generated<AlertChannel[]>;
  updated_at: Timestamp;
}

export interface AttendanceSessionTable {
  id: Id;
  tenant_id: string;
  branch_id: string;
  group_id: string;
  on_date: DateOnly;
  kind: 'daily' | 'period';
  slot_id: string | null;
  period_id: string | null;
  subject_id: string | null;
  staff_id: string | null;
  starts_at: string | null;
  ends_at: string | null;
  locks_at: Timestamp;
  version: Generated<number>;
  recording_status: Generated<'none' | 'pending' | 'ready'>;
  created_by_user_id: string | null;
  updated_by_user_id: string | null;
  created_at: CreatedAt;
  updated_at: Timestamp;
}

export interface AttendanceRecordTable {
  tenant_id: string;
  session_id: string;
  student_id: string;
  status: AttendanceStatus;
  note: string | null;
  source: Generated<AttendanceSource>;
  changed_in_version: number;
  marked_by_user_id: string | null;
  updated_at: Timestamp;
}

export interface AttendanceChangeItem {
  studentId: string;
  status: AttendanceStatus;
  note?: string | null;
}

export interface AttendanceChangeTable {
  id: Id;
  tenant_id: string;
  session_id: string;
  requested_by_user_id: string | null;
  reason: string;
  changes: ColumnType<AttendanceChangeItem[], string, string>;
  status: Generated<'pending' | 'approved' | 'rejected'>;
  decided_by_user_id: string | null;
  decided_at: Timestamp | null;
  decision_note: string | null;
  created_at: CreatedAt;
}

export interface AttendanceSyncOpTable {
  tenant_id: string;
  op_id: string;
  user_id: string;
  session_id: string | null;
  result: ColumnType<Record<string, unknown>, string, string>;
  created_at: CreatedAt;
}

export interface RecordingTable {
  id: Id;
  tenant_id: string;
  session_id: string;
  kind: 'link' | 'upload';
  url: string | null;
  file_key: string | null;
  filename: string | null;
  content_type: string | null;
  size_bytes: ColumnType<string | null, number | null | undefined, number | null>;
  created_by_user_id: string | null;
  created_at: CreatedAt;
}

export type NotificationKind =
  | 'attendance_alert'
  | 'attendance_corrected'
  | 'fee_reminder'
  | 'fee_receipt'
  // Phase 9 (ADR 0011)
  | 'notice'
  | 'class_post'
  | 'chat_message'
  | 'assignment_published'
  | 'assignment_graded'
  | 'assignment_returned'
  | 'ptm_booked'
  | 'ptm_reminder'
  | 'service_task_assigned'
  | 'credits_low'
  | 'report_paused'
  // Phase 10 (ADR 0012)
  | 'recording_expiring'
  | 'recording_failed'
  // Phase 11 (ADR 0013)
  | 'leave_requested'
  | 'leave_decided'
  | 'payslip_ready'
  | 'cover_needed'
  // Phase 12 (ADR 0014)
  | 'bus_approaching'
  | 'bus_boarding'
  | 'hostel_absent'
  | 'canteen_low_balance'
  | 'canteen_purchase'
  | 'canteen_topup';

export type NotificationStatus = 'queued' | 'sent' | 'failed' | 'skipped' | 'no_credit';

export interface NotificationTable {
  id: Id;
  tenant_id: string;
  kind: NotificationKind;
  channel: AlertChannel;
  guardian_id: string | null;
  membership_id: string | null;
  student_id: string | null;
  params: ColumnType<Record<string, string>, string | undefined, string>;
  dedupe_key: string;
  status: Generated<NotificationStatus>;
  attempts: Generated<number>;
  last_error: string | null;
  created_at: CreatedAt;
  sent_at: Timestamp | null;
  read_at: Timestamp | null;
  credits_used: Generated<number>;
  link: string | null;
}

// ---------------------------------------------------------------- Phase 7 (ADR 0009)

/** A `numeric` column: pg returns text to keep precision; write a number or text. */
type Numeric = ColumnType<string, number | string, number | string>;
type NullableNumeric = ColumnType<
  string | null,
  number | string | null | undefined,
  number | string | null
>;
type Json<T> = ColumnType<T, string, string>;

export interface GradingSchemeTable {
  id: Id;
  tenant_id: string;
  name: string;
  template_key: string | null;
  archived_at: Timestamp | null;
  created_by_user_id: string | null;
  created_at: CreatedAt;
}

export interface GradingSchemeVersionTable {
  id: Id;
  tenant_id: string;
  scheme_id: string;
  version: number;
  /** GradingRules (packages/domain/src/grading.ts). */
  rules: Json<Record<string, unknown>>;
  note: string | null;
  created_by_user_id: string | null;
  created_at: CreatedAt;
}

export interface ReportCardTemplateTable {
  id: Id;
  tenant_id: string;
  name: string;
  options: Json<Record<string, unknown>>;
  created_at: CreatedAt;
  updated_at: Timestamp;
}

export interface ResultSettingTable {
  tenant_id: string;
  hold_for_fee_dues: Generated<boolean>;
  updated_at: Timestamp;
}

export type AssessmentKindValue =
  'exam' | 'unit_test' | 'class_test' | 'assignment' | 'project' | 'practical' | 'online_test';

export interface AssessmentTable {
  id: Id;
  tenant_id: string;
  branch_id: string;
  academic_year_id: string;
  term_id: string | null;
  group_id: string;
  name: string;
  kind: AssessmentKindValue;
  starts_on: DateOnly;
  ends_on: DateOnly | null;
  lock_on: DateOnly | null;
  locks_at: Timestamp | null;
  created_by_user_id: string | null;
  created_at: CreatedAt;
  updated_at: Timestamp;
}

export interface AssessmentComponentTable {
  id: Id;
  tenant_id: string;
  assessment_id: string;
  subject_id: string;
  name: Generated<string>;
  max_marks: Numeric;
  pass_marks: NullableNumeric;
  credits: NullableNumeric;
  exam_date: DateOnly | null;
  starts_at: string | null;
  ends_at: string | null;
  room_id: string | null;
  sort_order: Generated<number>;
  created_at: CreatedAt;
}

export type SheetStatusValue = 'draft' | 'submitted' | 'moderated' | 'approved';

export interface MarkSheetTable {
  id: Id;
  tenant_id: string;
  component_id: string;
  group_id: string;
  status: Generated<SheetStatusValue>;
  submitted_by_user_id: string | null;
  submitted_at: Timestamp | null;
  moderated_by_user_id: string | null;
  moderated_at: Timestamp | null;
  approved_by_user_id: string | null;
  approved_at: Timestamp | null;
  returned_note: string | null;
  updated_at: Timestamp;
}

export type MarkStatusValue = 'scored' | 'absent' | 'exempt';

export interface MarkTable {
  tenant_id: string;
  component_id: string;
  student_id: string;
  score: NullableNumeric;
  status: Generated<MarkStatusValue>;
  entered_by_user_id: string | null;
  updated_at: Timestamp;
}

export type ResultSetStatus = 'draft' | 'computing' | 'computed' | 'publishing' | 'published';

export interface ResultSetTable {
  id: Id;
  tenant_id: string;
  branch_id: string;
  academic_year_id: string;
  term_id: string | null;
  group_id: string;
  name: string;
  scheme_version_id: string;
  template_id: string | null;
  rank_scope: Generated<'none' | 'section' | 'class'>;
  show_percentile: Generated<boolean>;
  status: Generated<ResultSetStatus>;
  revision: Generated<number>;
  published_revision: number | null;
  stale: Generated<boolean>;
  job_id: string | null;
  computed_at: Timestamp | null;
  published_at: Timestamp | null;
  published_by_user_id: string | null;
  created_by_user_id: string | null;
  created_at: CreatedAt;
  updated_at: Timestamp;
}

export interface ResultSetAssessmentTable {
  tenant_id: string;
  result_set_id: string;
  assessment_id: string;
  weight: Numeric;
}

export interface ResultTable {
  tenant_id: string;
  result_set_id: string;
  revision: number;
  student_id: string;
  group_id: string;
  scheme_version_id: string;
  percentage: NullableNumeric;
  grade: string | null;
  gpa: NullableNumeric;
  cgpa: NullableNumeric;
  outcome: 'pass' | 'fail' | 'incomplete';
  rank: number | null;
  percentile: NullableNumeric;
  /** SubjectResult[] (packages/domain/src/grading.ts). */
  subjects: Json<Record<string, unknown>[]>;
  attendance: ColumnType<Record<string, unknown> | null, string | null, string | null>;
  computed_at: Timestamp;
}

export interface ResultRemarkTable {
  tenant_id: string;
  result_set_id: string;
  student_id: string;
  remark: string;
  updated_by_user_id: string | null;
  updated_at: Timestamp;
}

export interface ResultSignoffTable {
  id: Id;
  tenant_id: string;
  result_set_id: string;
  revision: number;
  kind: 'class' | 'principal';
  group_id: string | null;
  signed_by_user_id: string | null;
  signer_name: string;
  signed_at: Timestamp;
}

export interface ResultHoldTable {
  tenant_id: string;
  result_set_id: string;
  student_id: string;
  reason: 'fee_dues' | 'other';
  note: string | null;
  created_by_user_id: string | null;
  created_at: CreatedAt;
}

export interface ReportCardTable {
  tenant_id: string;
  result_set_id: string;
  revision: number;
  student_id: string;
  file_key: string;
  size_bytes: ColumnType<string, number, number>;
  generated_at: Timestamp;
}

export interface QuestionOption {
  id: string;
  text: string;
}

export interface QuestionTable {
  id: Id;
  tenant_id: string;
  branch_id: string;
  group_id: string;
  subject_id: string;
  text: string;
  options: Json<QuestionOption[]>;
  correct: string[];
  marks: Numeric;
  difficulty: 'easy' | 'medium' | 'hard' | null;
  tags: Generated<string[]>;
  created_by_user_id: string | null;
  archived_at: Timestamp | null;
  created_at: CreatedAt;
  updated_at: Timestamp;
}

export interface OnlineTestTable {
  id: Id;
  tenant_id: string;
  branch_id: string;
  group_id: string;
  subject_id: string;
  title: string;
  instructions: string | null;
  opens_at: Timestamp;
  closes_at: Timestamp;
  duration_minutes: number;
  shuffle: Generated<boolean>;
  negative_marking: ColumnType<string, number | string | undefined, number | string>;
  show_score: Generated<'after_submit' | 'after_close' | 'never'>;
  status: Generated<'draft' | 'published'>;
  component_id: string | null;
  created_by_user_id: string | null;
  published_at: Timestamp | null;
  created_at: CreatedAt;
  updated_at: Timestamp;
}

export interface QuestionSnapshot {
  text: string;
  options: QuestionOption[];
  correct: string[];
  multiple: boolean;
}

export interface OnlineTestQuestionTable {
  tenant_id: string;
  test_id: string;
  question_id: string;
  position: number;
  marks: Numeric;
  snapshot: ColumnType<QuestionSnapshot | null, string | null | undefined, string | null>;
}

export interface OnlineTestAttemptTable {
  id: Id;
  tenant_id: string;
  test_id: string;
  student_id: string;
  started_at: Timestamp;
  deadline_at: Timestamp;
  submitted_at: Timestamp | null;
  question_order: string[];
  answers: ColumnType<Record<string, string[]>, string | undefined, string>;
  score: NullableNumeric;
  max_score: NullableNumeric;
  result: ColumnType<Record<string, unknown> | null, string | null | undefined, string | null>;
  graded_at: Timestamp | null;
  updated_at: Timestamp;
}

// ---------------------------------------------------------------- Phase 8 (ADR 0010)

/** A `bigint` minor-unit column: pg returns text; read with Number(). */
type Minor = ColumnType<string, number | string, number | string>;
type MinorDefault = ColumnType<string, number | string | undefined, number | string>;
type NullableMinor = ColumnType<
  string | null,
  number | string | null | undefined,
  number | string | null
>;
type BigId = ColumnType<string, never, never>;

export type FeeStructureStatus = 'draft' | 'published';
export type FeeInvoiceStatus = 'open' | 'partly_paid' | 'paid' | 'cancelled';
export type FeePaymentMethod = 'cash' | 'cheque' | 'bank_transfer' | 'upi' | 'card' | 'online';
export type FeeCollectionMode = 'bypass' | 'platform';
export type GatewayProvider = 'razorpay' | 'stripe' | 'simulated';
export type ReconOutcome =
  'matched' | 'recovered' | 'missing_in_records' | 'missing_at_gateway' | 'amount_mismatch';
export type GatewayTxnKind = 'payment' | 'refund' | 'payout' | 'deposit';
export type PayoutStatus = 'pending_approval' | 'rejected' | 'processing' | 'paid' | 'failed';

export interface FeeSettingTable {
  tenant_id: string;
  receipt_prefix: Generated<string>;
  fy_start_month: Generated<number>;
  reminders_enabled: Generated<boolean>;
  reminder_offsets: Generated<number[]>;
  reminder_channels: Generated<AlertChannel[]>;
  updated_at: Timestamp;
}

export interface FeeHeadTable {
  id: Id;
  tenant_id: string;
  name: string;
  archived_at: Timestamp | null;
  created_at: CreatedAt;
}

export interface FeeStructureTable {
  id: Id;
  tenant_id: string;
  branch_id: string;
  academic_year_id: string;
  group_id: string;
  name: string;
  status: Generated<FeeStructureStatus>;
  fine_kind: 'flat' | 'per_day' | null;
  fine_amount_minor: NullableMinor;
  fine_grace_days: Generated<number>;
  fine_cap_minor: NullableMinor;
  applied_at: Timestamp | null;
  created_by_user_id: string | null;
  created_at: CreatedAt;
  updated_at: Timestamp;
}

export interface FeeInstalmentTable {
  id: Id;
  tenant_id: string;
  structure_id: string;
  name: string;
  due_on: ColumnType<string, string, string>;
  position: Generated<number>;
}

export interface FeeStructureLineTable {
  tenant_id: string;
  structure_id: string;
  instalment_id: string;
  head_id: string;
  amount_minor: Minor;
}

export interface ConcessionTypeTable {
  id: Id;
  tenant_id: string;
  name: string;
  kind: 'percent' | 'fixed';
  value: Numeric;
  head_ids: Generated<string[]>;
  is_scholarship: Generated<boolean>;
  archived_at: Timestamp | null;
  created_at: CreatedAt;
}

export interface StudentConcessionTable {
  id: Id;
  tenant_id: string;
  student_id: string;
  academic_year_id: string;
  type_id: string;
  status: Generated<'pending' | 'approved' | 'rejected' | 'revoked'>;
  reason: string | null;
  requested_by_user_id: string | null;
  decided_by_user_id: string | null;
  decided_at: Timestamp | null;
  created_at: CreatedAt;
}

export interface FeeInvoiceTable {
  id: Id;
  tenant_id: string;
  branch_id: string;
  student_id: string;
  academic_year_id: string | null;
  structure_id: string | null;
  instalment_id: string | null;
  title: string;
  due_on: ColumnType<string, string, string>;
  currency: string;
  gross_minor: Minor;
  concession_minor: MinorDefault;
  fine_minor: MinorDefault;
  fine_waived_minor: MinorDefault;
  paid_principal_minor: MinorDefault;
  paid_fine_minor: MinorDefault;
  status: Generated<FeeInvoiceStatus>;
  cancelled_at: Timestamp | null;
  cancel_reason: string | null;
  created_at: CreatedAt;
  updated_at: Timestamp;
}

export interface FeeInvoiceLineTable {
  tenant_id: string;
  invoice_id: string;
  head_id: string;
  gross_minor: Minor;
  concession_minor: MinorDefault;
  concession_parts: ColumnType<
    { concessionId: string; amountMinor: number }[],
    string | undefined,
    string
  >;
}

export interface ReceiptCounterTable {
  tenant_id: string;
  fy: string;
  last_no: Generated<number>;
}

export interface GatewayAccountTable {
  id: Id;
  tenant_id: string;
  branch_id: string | null;
  provider: GatewayProvider;
  mode: 'own' | 'platform';
  label: string;
  key_id: string | null;
  secret_enc: string | null;
  webhook_secret_enc: string | null;
  connected_account_id: string | null;
  status: Generated<'active' | 'disabled'>;
  created_at: CreatedAt;
}

export interface FeeCheckoutTable {
  id: Id;
  tenant_id: string;
  /** Null only for a canteen top-up of a staff member's wallet. */
  student_id: string | null;
  account_id: string;
  invoice_ids: string[];
  amount_minor: Minor;
  currency: string;
  status: Generated<'created' | 'paid' | 'failed' | 'expired'>;
  gateway_ref: string | null;
  url: string | null;
  payment_id: string | null;
  created_by_user_id: string | null;
  /** Phase 14: a canteen wallet top-up rides the fee gateway flow. */
  purpose: Generated<'fees' | 'canteen_topup'>;
  canteen_wallet_id: string | null;
  canteen_topup_id: string | null;
  created_at: CreatedAt;
}

export interface FeePaymentTable {
  id: Id;
  tenant_id: string;
  branch_id: string;
  student_id: string;
  amount_minor: Minor;
  currency: string;
  mode: FeeCollectionMode;
  method: FeePaymentMethod;
  source: 'manual' | 'webhook' | 'reconciliation';
  gateway_account_id: string | null;
  gateway_ref: string | null;
  checkout_id: string | null;
  paid_on: ColumnType<string, string, string>;
  reference: string | null;
  note: string | null;
  receipt_no: string;
  advance_minor: MinorDefault;
  advance_used_minor: MinorDefault;
  refunded_minor: MinorDefault;
  status: Generated<'succeeded' | 'bounced'>;
  bounced_at: Timestamp | null;
  idempotency_key: string;
  received_by_user_id: string | null;
  created_at: CreatedAt;
}

export interface FeeAllocationTable {
  id: BigId;
  tenant_id: string;
  payment_id: string;
  invoice_id: string;
  kind: 'payment' | 'advance' | 'refund' | 'bounce';
  fine_minor: MinorDefault;
  principal_minor: MinorDefault;
  created_at: CreatedAt;
}

export interface FeeRefundTable {
  id: Id;
  tenant_id: string;
  payment_id: string;
  amount_minor: Minor;
  method: 'gateway' | 'manual';
  status: Generated<'processing' | 'succeeded' | 'failed'>;
  reason: string;
  reference: string | null;
  gateway_ref: string | null;
  idempotency_key: string;
  reversed: ColumnType<
    { invoiceId: string; fineMinor: number; principalMinor: number }[],
    string | undefined,
    string
  >;
  advance_minor: MinorDefault;
  created_by_user_id: string | null;
  created_at: CreatedAt;
}

export interface FeeWebhookEventTable {
  id: Id;
  tenant_id: string;
  account_id: string;
  event_id: string;
  event_type: string;
  payload: Json<unknown>;
  status: Generated<'received' | 'processed' | 'ignored' | 'failed'>;
  error: string | null;
  received_at: CreatedAt;
  processed_at: Timestamp | null;
}

export interface SimulatedGatewayTxnTable {
  id: Id;
  tenant_id: string;
  account_id: string;
  kind: GatewayTxnKind;
  ref: string;
  amount_minor: Minor;
  fee_minor: MinorDefault;
  tax_minor: MinorDefault;
  currency: string;
  notes: ColumnType<Record<string, string>, string | undefined, string>;
  status: Generated<'succeeded' | 'failed'>;
  settled_on: ColumnType<string, string, string>;
  created_at: CreatedAt;
}

export interface ReconciliationRunTable {
  id: Id;
  tenant_id: string;
  account_id: string;
  on_date: ColumnType<string, string, string>;
  status: Generated<'running' | 'matched' | 'discrepancies' | 'failed'>;
  counts: ColumnType<Record<string, number>, string | undefined, string>;
  error: string | null;
  started_at: Timestamp;
  finished_at: Timestamp | null;
}

export interface ReconciliationItemTable {
  id: Id;
  tenant_id: string;
  run_id: string;
  outcome: ReconOutcome;
  kind: GatewayTxnKind;
  gateway_ref: string | null;
  our_amount_minor: NullableMinor;
  gateway_amount_minor: NullableMinor;
  fee_minor: MinorDefault;
  tax_minor: MinorDefault;
  payment_id: string | null;
  note: string | null;
}

export type LedgerAccountType = 'asset' | 'liability' | 'income' | 'expense' | 'equity';

export interface LedgerAccountTable {
  id: Id;
  tenant_id: string;
  key: string;
  name: string;
  type: LedgerAccountType;
  created_at: CreatedAt;
}

export interface LedgerEntryTable {
  id: Id;
  tenant_id: string;
  branch_id: string | null;
  kind: string;
  occurred_on: ColumnType<string, string, string>;
  memo: string;
  source_type: string | null;
  source_id: string | null;
  mode: FeeCollectionMode | null;
  idempotency_key: string;
  reverses_entry_id: string | null;
  created_by_user_id: string | null;
  created_at: CreatedAt;
}

export interface LedgerPostingTable {
  id: BigId;
  tenant_id: string;
  entry_id: string;
  account_id: string;
  amount_minor: Minor;
  currency: string;
}

export interface PlatformBalanceTable {
  tenant_id: string;
  currency: string;
  balance_minor: MinorDefault;
  updated_at: Timestamp;
}

export interface DepositTable {
  id: Id;
  tenant_id: string;
  amount_minor: Minor;
  currency: string;
  reference: string;
  note: string | null;
  created_by_user_id: string | null;
  created_at: CreatedAt;
}

export interface ExpenseTable {
  id: Id;
  tenant_id: string;
  branch_id: string | null;
  category: string;
  amount_minor: Minor;
  currency: string;
  spent_on: ColumnType<string, string, string>;
  paid_from: 'cash' | 'bank';
  payee: string | null;
  reference: string | null;
  note: string | null;
  voided_at: Timestamp | null;
  void_reason: string | null;
  created_by_user_id: string | null;
  created_at: CreatedAt;
}

export interface PayoutTable {
  id: Id;
  tenant_id: string;
  branch_id: string | null;
  purpose: 'salary' | 'vendor' | 'refund' | 'other';
  payee_name: string;
  payee_account: string | null;
  amount_minor: Minor;
  currency: string;
  mode: FeeCollectionMode;
  status: Generated<PayoutStatus>;
  reference: string | null;
  note: string | null;
  gateway_account_id: string | null;
  gateway_ref: string | null;
  failure_reason: string | null;
  created_by_user_id: string;
  decided_by_user_id: string | null;
  decided_at: Timestamp | null;
  paid_at: Timestamp | null;
  created_at: CreatedAt;
  /** Phase 11: the payslip a salary payout pays. */
  payslip_id: Generated<string | null>;
}

// ---------------------------------------------------------------- Phase 9 (ADR 0011)

export type AudienceKind = 'staff' | 'students' | 'parents';
export type CreditChannel = 'sms' | 'whatsapp';
export type FilePurpose = 'notice' | 'assignment' | 'submission' | 'material' | 'task' | 'visitor';
/** A weekly window in the tenant's time zone: weekday 1 = Monday ... 7 = Sunday, times HH:MM. */
export interface OfficeWindow {
  weekday: number;
  start: string;
  end: string;
}
type Arr<T> = ColumnType<T[], T[] | undefined, T[]>;

export interface CommsSettingTable {
  tenant_id: string;
  office_hours_mode: Generated<'hold' | 'block'>;
  office_hours: ColumnType<OfficeWindow[], string | undefined, string>;
  credit_warning_level: Generated<number>;
  sms_sender_id: string | null;
  dlt_entity_id: string | null;
  sms_templates: ColumnType<Record<string, string>, string | undefined, string>;
  whatsapp_templates: ColumnType<
    Record<string, { name: string; language: string }>,
    string | undefined,
    string
  >;
  updated_at: Timestamp;
}

export interface OfficeHoursTable {
  tenant_id: string;
  membership_id: string;
  windows: ColumnType<OfficeWindow[], string | undefined, string>;
  updated_at: Timestamp;
}

export interface StoredFileTable {
  id: Id;
  tenant_id: string;
  purpose: FilePurpose;
  file_key: string;
  filename: string;
  content_type: string;
  size_bytes: Minor;
  owner_id: string | null;
  created_by_user_id: string;
  created_at: CreatedAt;
  attached_at: Timestamp | null;
}

export interface NoticeTable {
  id: Id;
  tenant_id: string;
  kind: Generated<'notice' | 'post'>;
  branch_id: string | null;
  group_id: string | null;
  audience: Arr<AudienceKind>;
  title: string | null;
  body: string;
  file_id: string | null;
  pinned: Generated<boolean>;
  channels: Arr<AlertChannel>;
  status: Generated<'published' | 'withdrawn' | 'hidden'>;
  recipients: Generated<number>;
  author_membership_id: string | null;
  author_user_id: string;
  author_name: string;
  published_at: Timestamp;
  withdrawn_at: Timestamp | null;
  withdrawn_by_user_id: string | null;
  hidden_reason: string | null;
}

export interface NoticeReadTable {
  tenant_id: string;
  notice_id: string;
  membership_id: string;
  read_at: Timestamp;
}

export interface ClassFeedTable {
  tenant_id: string;
  group_id: string;
  enabled_by_user_id: string;
  enabled_at: Timestamp;
}

export interface ConversationTable {
  id: Id;
  tenant_id: string;
  student_id: string;
  staff_membership_id: string;
  guardian_id: string;
  guardian_membership_id: string;
  status: Generated<'open' | 'closed'>;
  closed_by_user_id: string | null;
  closed_reason: string | null;
  last_message_at: Timestamp | null;
  staff_read_at: Timestamp | null;
  guardian_read_at: Timestamp | null;
  staff_notified_at: Timestamp | null;
  guardian_notified_at: Timestamp | null;
  staff_notify_due_at: Timestamp | null;
  reported: Generated<boolean>;
  created_at: CreatedAt;
}

export interface ChatMessageTable {
  id: Id;
  tenant_id: string;
  conversation_id: string;
  sender_membership_id: string;
  sender_side: 'staff' | 'guardian';
  body: string;
  after_hours: Generated<boolean>;
  created_at: CreatedAt;
  reported_at: Timestamp | null;
  reported_by_user_id: string | null;
  report_reason: string | null;
  hidden_at: Timestamp | null;
  hidden_by_user_id: string | null;
  hidden_reason: string | null;
}

export interface PushSubscriptionTable {
  id: Id;
  tenant_id: string;
  membership_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  user_agent: string | null;
  created_at: CreatedAt;
  last_success_at: Timestamp | null;
}

export interface MessageCreditTable {
  tenant_id: string;
  channel: CreditChannel;
  balance: MinorDefault;
  warned_on: ColumnType<string | null, string | null | undefined, string | null>;
  updated_at: Timestamp;
}

export interface CreditTxnTable {
  id: Id;
  tenant_id: string;
  channel: CreditChannel;
  delta: Minor;
  balance_after: Minor;
  reason: 'purchase' | 'grant' | 'send' | 'refund' | 'adjustment';
  ref: string | null;
  note: string | null;
  notification_id: string | null;
  created_at: CreatedAt;
}

export type CalendarEventKind = 'event' | 'exam' | 'ptm' | 'holiday' | 'other';

export interface CalendarEventTable {
  id: Id;
  tenant_id: string;
  kind: Generated<CalendarEventKind>;
  title: string;
  description: string | null;
  location: string | null;
  branch_id: string | null;
  group_id: string | null;
  audience: Arr<AudienceKind>;
  starts_at: Timestamp;
  ends_at: Timestamp;
  all_day: Generated<boolean>;
  slot_minutes: number | null;
  created_by_user_id: string;
  created_at: CreatedAt;
  cancelled_at: Timestamp | null;
}

export interface PtmSlotTable {
  id: Id;
  tenant_id: string;
  event_id: string;
  staff_membership_id: string;
  starts_at: Timestamp;
  ends_at: Timestamp;
  student_id: string | null;
  booked_by_membership_id: string | null;
  booked_at: Timestamp | null;
  reminded_at: Timestamp | null;
}

export interface AssignmentTable {
  id: Id;
  tenant_id: string;
  branch_id: string;
  group_id: string;
  subject_id: string;
  title: string;
  instructions: string | null;
  file_id: string | null;
  due_at: Timestamp;
  max_marks: NullableNumeric;
  allow_late: Generated<boolean>;
  status: Generated<'draft' | 'published'>;
  created_by_user_id: string;
  author_name: string;
  published_at: Timestamp | null;
  created_at: CreatedAt;
  updated_at: Timestamp;
}

export interface AssignmentSubmissionTable {
  id: Id;
  tenant_id: string;
  assignment_id: string;
  student_id: string;
  body: string | null;
  file_id: string | null;
  submitted_at: Timestamp;
  late: Generated<boolean>;
  status: Generated<'submitted' | 'returned' | 'graded'>;
  marks: NullableNumeric;
  feedback: string | null;
  graded_by_user_id: string | null;
  graded_at: Timestamp | null;
}

export interface MaterialTable {
  id: Id;
  tenant_id: string;
  branch_id: string;
  group_id: string | null;
  subject_id: string;
  title: string;
  description: string | null;
  kind: 'file' | 'link';
  file_id: string | null;
  url: string | null;
  created_by_user_id: string;
  author_name: string;
  created_at: CreatedAt;
  archived_at: Timestamp | null;
}

export interface OpsSettingTable {
  tenant_id: string;
  task_photo_required: Generated<boolean>;
  visitor_retention_days: Generated<number>;
  updated_at: Timestamp;
}

export type ServiceTaskStatus = 'open' | 'in_progress' | 'done' | 'cancelled';
export type ServiceTaskCategory =
  'repair' | 'cleaning' | 'electrical' | 'plumbing' | 'it' | 'other';
export type ServiceTaskPriority = 'low' | 'normal' | 'high' | 'urgent';

export interface ServiceTaskTable {
  id: Id;
  tenant_id: string;
  branch_id: string;
  title: string;
  description: string | null;
  category: Generated<ServiceTaskCategory>;
  location: string | null;
  priority: Generated<ServiceTaskPriority>;
  status: Generated<ServiceTaskStatus>;
  assignee_membership_id: string | null;
  raised_by_user_id: string;
  due_on: ColumnType<string | null, string | null | undefined, string | null>;
  done_at: Timestamp | null;
  created_at: CreatedAt;
  updated_at: Timestamp;
}

export interface ServiceTaskEventTable {
  id: Id;
  tenant_id: string;
  task_id: string;
  kind: 'created' | 'assigned' | 'started' | 'done' | 'reopened' | 'cancelled' | 'note';
  note: string | null;
  file_ids: Arr<string>;
  actor_user_id: string;
  actor_name: string;
  created_at: CreatedAt;
}

export interface VisitorTable {
  id: Id;
  tenant_id: string;
  branch_id: string;
  name: string;
  phone: string | null;
  purpose: string;
  host_staff_id: string | null;
  host_text: string | null;
  student_id: string | null;
  id_proof: string | null;
  badge_no: string | null;
  photo_file_id: string | null;
  note: string | null;
  checked_in_at: Timestamp;
  checked_out_at: Timestamp | null;
  checked_in_by_user_id: string;
  checked_out_by_user_id: string | null;
  /** Phase 12: a visit to a hostel (ADR 0014 section 4). */
  hostel_id: Generated<string | null>;
}

export type ReportFormat = 'pdf' | 'xlsx' | 'csv';

export interface ReportScheduleTable {
  id: Id;
  tenant_id: string;
  report_key: string;
  params: ColumnType<Record<string, string>, string | undefined, string>;
  format: ReportFormat;
  frequency: 'daily' | 'weekly' | 'monthly';
  weekday: number | null;
  month_day: number | null;
  hour: number;
  recipients: Arr<string>;
  owner_membership_id: string;
  owner_user_id: string;
  status: Generated<'active' | 'paused'>;
  paused_reason: string | null;
  next_run_at: Timestamp;
  last_run_at: Timestamp | null;
  created_at: CreatedAt;
}

export interface ReportRunTable {
  id: Id;
  tenant_id: string;
  schedule_id: string;
  started_at: Timestamp;
  finished_at: Timestamp | null;
  status: 'sent' | 'failed' | 'paused';
  rows: number | null;
  recipients: number | null;
  error: string | null;
}

// ---------------------------------------------------------------- Phase 10 (ADR 0012)

export interface LiveSettingTable {
  tenant_id: string;
  auto_attendance: Generated<boolean>;
  min_presence_percent: Generated<number>;
  late_after_minutes: Generated<number>;
  record_by_default: Generated<boolean>;
  audio_kbps: Generated<number>;
  updated_at: Timestamp;
}

export type LiveAttendanceStatus = 'pending' | 'applied' | 'skipped_locked' | 'off' | 'failed';

export interface LiveSessionTable {
  id: Id;
  tenant_id: string;
  branch_id: string;
  group_id: string;
  slot_id: string | null;
  subject_id: string | null;
  staff_id: string | null;
  on_date: DateOnly;
  scheduled_start: Timestamp;
  scheduled_end: Timestamp;
  status: Generated<'live' | 'ended'>;
  recording: Generated<boolean>;
  recording_note: 'off' | 'no_feature' | 'storage_full' | null;
  started_at: Timestamp;
  started_by_user_id: string;
  ended_at: Timestamp | null;
  ended_by_user_id: string | null;
  end_reason: 'host' | 'room_finished' | 'timeout' | null;
  attendance_status: Generated<LiveAttendanceStatus>;
  attendance_session_id: string | null;
  delete_at: Timestamp | null;
  warned_at: Timestamp | null;
  tier: Generated<'hot' | 'infrequent'>;
  media_deleted_at: Timestamp | null;
  created_at: CreatedAt;
}

export interface LivePresenceTable {
  id: Id;
  tenant_id: string;
  session_id: string;
  membership_id: string;
  student_id: string | null;
  role: 'host' | 'student' | 'staff';
  joined_at: Timestamp;
  left_at: Timestamp | null;
}

export interface LiveQualityTable {
  id: Id;
  tenant_id: string;
  session_id: string;
  membership_id: string;
  at: Timestamp;
  join_ms: number | null;
  packet_loss_pct: number | null;
  bitrate_kbps: number | null;
  rtt_ms: number | null;
  jitter_ms: number | null;
}

export interface BoardEventTable {
  tenant_id: string;
  session_id: string;
  seq: number;
  t_ms: number;
  kind: 'stroke' | 'erase' | 'clear' | 'page';
  data: ColumnType<Record<string, unknown>, string, string>;
  bytes: number;
  created_at: CreatedAt;
}

export interface LiveChatTable {
  id: Id;
  tenant_id: string;
  session_id: string;
  membership_id: string | null;
  author_name: string;
  body: string;
  t_ms: number;
  hidden: Generated<boolean>;
  sent_at: Timestamp;
}

export type MediaTrackStatus =
  | 'recording'
  | 'raw_ready'
  | 'encoding'
  | 'qc'
  | 'packaging'
  | 'ready'
  | 'qc_failed'
  | 'failed'
  | 'deleted';

export interface MediaTrackTable {
  id: Id;
  tenant_id: string;
  session_id: string;
  kind: 'board' | 'camera' | 'audio';
  source: 'screen' | 'whiteboard' | 'board_camera' | 'camera' | 'microphone';
  track_sid: string;
  egress_id: string | null;
  offset_ms: Generated<number>;
  status: Generated<MediaTrackStatus>;
  raw_key: string | null;
  raw_bytes: ColumnType<string | null, number | null | undefined, number | null>;
  raw_duration_ms: number | null;
  raw_deleted_at: Timestamp | null;
  encoded_key: string | null;
  encoded_bytes: ColumnType<string | null, number | null | undefined, number | null>;
  encoded_duration_ms: number | null;
  codec: string | null;
  qc_status: Generated<'pending' | 'passed' | 'failed'>;
  qc_vmaf: number | null;
  qc_sharpness: number | null;
  qc_reasons: Generated<string[]>;
  attempts: Generated<number>;
  error: string | null;
  alerted_at: Timestamp | null;
  claimed_at: Timestamp | null;
  claimed_by: string | null;
  started_at: Timestamp;
  ended_at: Timestamp | null;
  created_at: CreatedAt;
  updated_at: Timestamp;
}

// ---------------------------------------------------------------- Phase 11 (ADR 0013)

type JsonDefault<T> = ColumnType<T, string | undefined, string>;
type NumericDefault = ColumnType<string, number | string | undefined, number | string>;

export interface HrSettingTable {
  tenant_id: string;
  leave_year_start_month: number;
  lates_per_half_day: Generated<number>;
  absent_is_lop: Generated<boolean>;
  updated_at: Timestamp;
}

export interface ShiftTable {
  id: Id;
  tenant_id: string;
  branch_id: string;
  name: string;
  starts_at: TimeOfDay;
  ends_at: TimeOfDay;
  grace_minutes: Generated<number>;
  full_day_minutes: number | null;
  archived_at: Timestamp | null;
  created_at: CreatedAt;
}

export type GeofenceMode = 'off' | 'flag' | 'require';

export interface BranchGeofenceTable {
  branch_id: string;
  tenant_id: string;
  latitude: number;
  longitude: number;
  radius_m: number;
  mode: GeofenceMode;
  updated_at: Timestamp;
}

export type StaffAttendanceStatus = 'present' | 'late' | 'half_day' | 'absent' | 'on_leave';
export type StaffAttendanceSource = 'app' | 'manual' | 'leave' | 'device';

export interface StaffAttendanceTable {
  id: Id;
  tenant_id: string;
  staff_id: string;
  branch_id: string;
  on_date: DateOnly;
  status: StaffAttendanceStatus;
  source: StaffAttendanceSource;
  check_in_at: Timestamp | null;
  check_out_at: Timestamp | null;
  late_minutes: Generated<number>;
  worked_minutes: number | null;
  latitude: number | null;
  longitude: number | null;
  accuracy_m: number | null;
  distance_m: number | null;
  outside_geofence: Generated<boolean>;
  leave_request_id: string | null;
  note: string | null;
  marked_by_user_id: string | null;
  updated_at: Timestamp;
}

export interface LeaveTypeTable {
  id: Id;
  tenant_id: string;
  code: string;
  name: string;
  paid: boolean;
  annual_days: NumericDefault;
  carry_forward_max: NumericDefault;
  allow_half_day: Generated<boolean>;
  active: Generated<boolean>;
  created_at: CreatedAt;
}

export interface LeaveBalanceTable {
  id: Id;
  tenant_id: string;
  staff_id: string;
  leave_type_id: string;
  year_start: DateOnly;
  granted: Numeric;
  carried: NumericDefault;
  adjusted: NumericDefault;
  used: NumericDefault;
  updated_at: Timestamp;
}

export type LeaveStatus = 'pending' | 'approved' | 'rejected' | 'cancelled';

export interface LeaveRequestTable {
  id: Id;
  tenant_id: string;
  staff_id: string;
  leave_type_id: string;
  starts_on: DateOnly;
  ends_on: DateOnly;
  half_day: Generated<boolean>;
  days: Numeric;
  reason: string | null;
  status: Generated<LeaveStatus>;
  requested_by_user_id: string;
  decided_by_user_id: string | null;
  decided_at: Timestamp | null;
  decision_note: string | null;
  cancelled_by_user_id: string | null;
  cancelled_at: Timestamp | null;
  created_at: CreatedAt;
}

export interface PayProfileTable {
  staff_id: string;
  tenant_id: string;
  country: 'IN' | 'US';
  payee_name: string;
  payee_account_enc: string | null;
  payee_account_last4: string | null;
  pay_mode: Generated<'bypass' | 'platform'>;
  statutory: JsonDefault<Record<string, unknown>>;
  updated_by_user_id: string | null;
  updated_at: Timestamp;
}

export interface SalaryStructureTable {
  id: Id;
  tenant_id: string;
  staff_id: string;
  effective_from: DateOnly;
  currency: string;
  lines: Json<Record<string, unknown>[]>;
  note: string | null;
  created_by_user_id: string;
  created_at: CreatedAt;
}

export type PayrollRunStatus =
  'draft' | 'computing' | 'computed' | 'approved' | 'paying' | 'paid' | 'cancelled';

export interface PayrollRunTable {
  id: Id;
  tenant_id: string;
  branch_id: string | null;
  period_start: DateOnly;
  currency: string;
  status: Generated<PayrollRunStatus>;
  job_id: string | null;
  provider: string | null;
  staff_count: Generated<number>;
  gross_minor: MinorDefault;
  statutory_minor: MinorDefault;
  other_deductions_minor: MinorDefault;
  net_minor: MinorDefault;
  employer_minor: MinorDefault;
  exceptions: JsonDefault<Record<string, unknown>[]>;
  error: string | null;
  pay_mode: 'bypass' | 'platform' | null;
  created_by_user_id: string;
  computed_by_user_id: string | null;
  computed_at: Timestamp | null;
  approved_by_user_id: string | null;
  approved_at: Timestamp | null;
  paid_by_user_id: string | null;
  paid_at: Timestamp | null;
  created_at: CreatedAt;
  updated_at: Timestamp;
}

export interface PayslipTable {
  id: Id;
  tenant_id: string;
  run_id: string;
  staff_id: string;
  branch_id: string;
  period_start: DateOnly;
  status: Generated<'draft' | 'final' | 'void'>;
  currency: string;
  days_in_period: number;
  days_employed: Numeric;
  lop_days: NumericDefault;
  payable_days: Numeric;
  lines: Json<Record<string, unknown>[]>;
  statutory: JsonDefault<Record<string, unknown>>;
  gross_minor: Minor;
  statutory_minor: Minor;
  other_deductions_minor: Minor;
  net_minor: Minor;
  employer_minor: MinorDefault;
  provider: string;
  provider_ref: string | null;
  published_at: Timestamp | null;
  created_at: CreatedAt;
}

export interface AppraisalTable {
  id: Id;
  tenant_id: string;
  staff_id: string;
  period: string;
  reviewer_user_id: string;
  reviewer_name: string;
  rating: number | null;
  strengths: string | null;
  improvements: string | null;
  goals: string | null;
  status: Generated<'draft' | 'shared' | 'acknowledged'>;
  shared_at: Timestamp | null;
  acknowledged_at: Timestamp | null;
  staff_comment: string | null;
  created_at: CreatedAt;
  updated_at: Timestamp;
}

// ---------------------------------------------------------------- Phase 12 (ADR 0014)

export interface VehicleTable {
  id: Id;
  tenant_id: string;
  branch_id: string;
  registration_no: string;
  kind: Generated<'bus' | 'van' | 'car' | 'other'>;
  capacity: number;
  note: string | null;
  last_latitude: number | null;
  last_longitude: number | null;
  last_position_at: Timestamp | null;
  archived_at: Timestamp | null;
  created_at: CreatedAt;
}

export type DeviceKind = 'attendance' | 'gps';

export interface DeviceTable {
  id: Id;
  tenant_id: string;
  branch_id: string;
  name: string;
  kind: DeviceKind;
  vendor: string | null;
  vehicle_id: string | null;
  key_prefix: string;
  key_hash: Buffer;
  last_seen_at: Timestamp | null;
  revoked_at: Timestamp | null;
  created_by_user_id: string;
  created_at: CreatedAt;
}

/** An Enterprise API key (ADR 0015 section 1): one role at tenant or branch scope. */
/** Which version of each legal document the organisation accepted (ADR 0015 section 8). */
export interface LegalAcceptanceTable {
  id: Id;
  tenant_id: string;
  document: string;
  version: string;
  accepted_by_user_id: string;
  accepted_by_name: string;
  accepted_at: CreatedAt;
  ip: string | null;
}

/** Where a tenant lives and the custom domain it answers on (ADR 0015 sections 2, 3). */
export interface TenantRouteTable {
  tenant_id: string;
  database_key: string | null;
  maintenance: Generated<boolean>;
  custom_domain: string | null;
  custom_domain_token: string | null;
  custom_domain_verified_at: Timestamp | null;
  updated_at: Timestamp;
}

export interface ApiKeyTable {
  id: Id;
  tenant_id: string;
  name: string;
  role_id: string;
  scope_type: 'tenant' | 'branch';
  branch_id: string | null;
  key_prefix: string;
  key_hash: Buffer;
  ip_allowlist: Generated<string[]>;
  expires_at: Timestamp | null;
  last_used_at: Timestamp | null;
  last_used_ip: string | null;
  created_by_user_id: string;
  created_at: CreatedAt;
  revoked_at: Timestamp | null;
}

export interface DeviceEnrolmentTable {
  id: Id;
  tenant_id: string;
  branch_id: string;
  code: string;
  student_id: string | null;
  staff_id: string | null;
  created_at: CreatedAt;
}

export type PunchDirection = 'in' | 'out' | 'unknown';
export type PunchResult = 'applied' | 'unknown_code' | 'ignored' | 'rejected';

export interface DevicePunchTable {
  id: Id;
  tenant_id: string;
  device_id: string;
  code: string;
  punched_at: Timestamp;
  direction: Generated<PunchDirection>;
  received_at: CreatedAt;
  result: PunchResult;
  reason: string | null;
  student_id: string | null;
  staff_id: string | null;
}

export interface TransportRouteTable {
  id: Id;
  tenant_id: string;
  branch_id: string;
  name: string;
  code: string | null;
  vehicle_id: string | null;
  driver_staff_id: string | null;
  attendant_staff_id: string | null;
  fee_minor: MinorDefault;
  archived_at: Timestamp | null;
  created_at: CreatedAt;
  updated_at: Timestamp;
}

export interface RouteStopTable {
  id: Id;
  tenant_id: string;
  route_id: string;
  seq: number;
  name: string;
  latitude: number;
  longitude: number;
  radius_m: Generated<number>;
  pickup_time: TimeOfDay | null;
  drop_time: TimeOfDay | null;
  fee_minor: NullableMinor;
  archived_at: Timestamp | null;
}

export type TransportDirection = 'both' | 'pickup' | 'drop';

export interface TransportAssignmentTable {
  id: Id;
  tenant_id: string;
  student_id: string;
  route_id: string;
  stop_id: string;
  direction: Generated<TransportDirection>;
  starts_on: DateOnly;
  ends_on: DateOnly | null;
  created_at: CreatedAt;
}

export interface TransportChargeTable {
  tenant_id: string;
  assignment_id: string;
  period_label: string;
  invoice_id: string;
  created_at: CreatedAt;
}

export type TripDirection = 'pickup' | 'drop';
export type TripStatus = 'running' | 'completed' | 'cancelled';

export interface TripTable {
  id: Id;
  tenant_id: string;
  route_id: string;
  vehicle_id: string | null;
  driver_staff_id: string | null;
  direction: TripDirection;
  on_date: DateOnly;
  status: Generated<TripStatus>;
  source: 'app' | 'device' | 'console';
  started_at: Generated<Date>;
  ended_at: Timestamp | null;
  started_by_user_id: string | null;
  last_latitude: number | null;
  last_longitude: number | null;
  last_speed_kmh: number | null;
  last_heading: number | null;
  last_accuracy_m: number | null;
  last_position_at: Timestamp | null;
}

export interface TripPositionTable {
  tenant_id: string;
  trip_id: string;
  recorded_at: Timestamp;
  received_at: CreatedAt;
  latitude: number;
  longitude: number;
  speed_kmh: number | null;
  heading: number | null;
  accuracy_m: number | null;
}

export interface TripStopEventTable {
  tenant_id: string;
  trip_id: string;
  stop_id: string;
  kind: 'arrived' | 'departed';
  at: Timestamp;
}

export type BoardingEvent = 'boarded' | 'dropped' | 'absent';

export interface TripBoardingTable {
  id: Id;
  tenant_id: string;
  trip_id: string;
  student_id: string;
  stop_id: string | null;
  event: BoardingEvent;
  at: Generated<Date>;
  source: 'app' | 'device';
  by_user_id: string | null;
}

export interface HostelTable {
  id: Id;
  tenant_id: string;
  branch_id: string;
  name: string;
  kind: 'boys' | 'girls' | 'mixed';
  warden_staff_id: string | null;
  archived_at: Timestamp | null;
  created_at: CreatedAt;
}

export interface HostelRoomTable {
  id: Id;
  tenant_id: string;
  hostel_id: string;
  name: string;
  floor: string | null;
  fee_minor: MinorDefault;
  archived_at: Timestamp | null;
}

export interface HostelBedTable {
  id: Id;
  tenant_id: string;
  room_id: string;
  label: string;
  archived_at: Timestamp | null;
}

export interface HostelAllocationTable {
  id: Id;
  tenant_id: string;
  hostel_id: string;
  bed_id: string;
  student_id: string;
  starts_on: DateOnly;
  ends_on: DateOnly | null;
  end_reason: string | null;
  created_at: CreatedAt;
}

export interface HostelChargeTable {
  tenant_id: string;
  allocation_id: string;
  period_label: string;
  invoice_id: string;
  created_at: CreatedAt;
}

export interface HostelRollCallTable {
  id: Id;
  tenant_id: string;
  hostel_id: string;
  on_date: DateOnly;
  session: 'morning' | 'night';
  taken_by_user_id: string;
  taken_at: Generated<Date>;
}

export type RollStatus = 'present' | 'absent' | 'leave';

export interface HostelRollEntryTable {
  tenant_id: string;
  roll_call_id: string;
  student_id: string;
  status: RollStatus;
  note: string | null;
}

export interface LibrarySettingTable {
  tenant_id: string;
  loan_days: Generated<number>;
  max_loans: Generated<number>;
  fine_per_day_minor: MinorDefault;
  fine_cap_minor: NullableMinor;
  updated_at: Timestamp;
}

export interface LibraryTitleTable {
  id: Id;
  tenant_id: string;
  branch_id: string;
  title: string;
  authors: string | null;
  isbn: string | null;
  publisher: string | null;
  published_year: number | null;
  subject: string | null;
  kind: Generated<'book' | 'periodical' | 'media' | 'other'>;
  replacement_minor: NullableMinor;
  created_at: CreatedAt;
}

export type CopyStatus = 'available' | 'on_loan' | 'lost' | 'withdrawn';

export interface LibraryCopyTable {
  id: Id;
  tenant_id: string;
  title_id: string;
  accession_no: string;
  shelf: string | null;
  status: Generated<CopyStatus>;
  created_at: CreatedAt;
}

export type FineStatus = 'none' | 'pending' | 'invoiced' | 'waived' | 'settled_outside';

export interface LibraryLoanTable {
  id: Id;
  tenant_id: string;
  copy_id: string;
  branch_id: string;
  student_id: string | null;
  staff_id: string | null;
  issued_at: Generated<Date>;
  issued_by_user_id: string;
  due_on: DateOnly;
  returned_at: Timestamp | null;
  returned_by_user_id: string | null;
  outcome: 'returned' | 'lost' | null;
  fine_minor: MinorDefault;
  fine_status: Generated<FineStatus>;
  fine_invoice_id: string | null;
  waive_reason: string | null;
}

export type InventoryKind = 'asset' | 'consumable';

export interface InventoryItemTable {
  id: Id;
  tenant_id: string;
  branch_id: string;
  name: string;
  sku: string | null;
  kind: InventoryKind;
  unit: Generated<string>;
  reorder_level: ColumnType<string, number | string | undefined, number | string>;
  on_hand: ColumnType<string, never, never>;
  archived_at: Timestamp | null;
  created_at: CreatedAt;
}

export interface InventoryPurchaseTable {
  id: Id;
  tenant_id: string;
  branch_id: string;
  supplier: string;
  invoice_no: string | null;
  purchased_on: DateOnly;
  paid_from: 'bank' | 'cash' | 'payable';
  currency: string;
  total_minor: Minor;
  note: string | null;
  created_by_user_id: string;
  created_at: CreatedAt;
}

export interface InventoryPurchaseLineTable {
  id: Id;
  tenant_id: string;
  purchase_id: string;
  item_id: string;
  quantity: Numeric;
  unit_cost_minor: Minor;
  amount_minor: Minor;
}

export type MovementKind = 'purchase' | 'issue' | 'return' | 'adjust' | 'dispose';

export interface InventoryMovementTable {
  id: Id;
  tenant_id: string;
  item_id: string;
  kind: MovementKind;
  quantity: Numeric;
  purchase_id: string | null;
  issued_to: string | null;
  staff_id: string | null;
  note: string | null;
  by_user_id: string;
  at: Generated<Date>;
}

// ---------------------------------------------------------------- Phase 14: canteen

export type CanteenFoodType = 'veg' | 'egg' | 'non_veg' | 'not_food';
export type CanteenSlot = 'breakfast' | 'morning_break' | 'lunch' | 'evening' | 'dinner';
export type CanteenPayMethod = 'wallet' | 'fee_account' | 'cash';
export type CanteenSaleStatus = 'completed' | 'unpaid' | 'voided';
export type CanteenTopupMethod = 'cash' | 'upi' | 'card' | 'bank_transfer' | 'online';
export type CanteenEntryKind = 'topup' | 'sale' | 'sale_reversal' | 'refund' | 'settle';
export type CanteenPreorderStatus = 'placed' | 'collected' | 'cancelled' | 'uncollected';
type TextArray = ColumnType<string[], string[] | undefined, string[]>;

export interface CanteenSettingTable {
  tenant_id: string;
  payment_mode: Generated<'prepaid' | 'postpaid'>;
  offline_allowance_minor: Minor;
  low_balance_minor: MinorDefault;
  uncollected: Generated<'charge' | 'refund'>;
  purchase_alerts: Generated<boolean>;
  updated_at: Generated<Date>;
}

export interface CanteenItemTable {
  id: Id;
  tenant_id: string;
  branch_id: string;
  name: string;
  category: string;
  price_minor: Minor;
  food_type: CanteenFoodType;
  contains: TextArray;
  tax_rate_bp: Generated<number>;
  inventory_item_id: string | null;
  available: Generated<boolean>;
  archived_at: Timestamp | null;
  created_at: CreatedAt;
}

export interface CanteenMenuTable {
  id: Id;
  tenant_id: string;
  branch_id: string;
  menu_date: DateOnly;
  slot: CanteenSlot;
  preorder_cutoff_at: Timestamp | null;
  closed_at: Timestamp | null;
  note: string | null;
  created_at: CreatedAt;
}

export interface CanteenMenuItemTable {
  id: Id;
  tenant_id: string;
  menu_id: string;
  item_id: string;
  max_preorders: number | null;
}

export interface CanteenWalletTable {
  id: Id;
  tenant_id: string;
  branch_id: string;
  student_id: string | null;
  staff_id: string | null;
  currency: string;
  /** Moved only by canteen_wallet_entry rows (the entry trigger). */
  balance_minor: ColumnType<string, never, never>;
  daily_limit_minor: Minor | null;
  blocked_categories: TextArray;
  blocked_item_ids: TextArray;
  card_uid: string | null;
  low_alerted_on: DateOnly | null;
  created_at: CreatedAt;
}

export interface CanteenTopupTable {
  id: Id;
  tenant_id: string;
  wallet_id: string;
  branch_id: string;
  amount_minor: Minor;
  currency: string;
  method: CanteenTopupMethod;
  source: 'manual' | 'webhook' | 'reconciliation';
  gateway_account_id: string | null;
  gateway_ref: string | null;
  checkout_id: string | null;
  receipt_no: string;
  reference: string | null;
  idempotency_key: string;
  received_by_user_id: string | null;
  created_at: CreatedAt;
}

export interface CanteenSaleTable {
  id: Id;
  tenant_id: string;
  branch_id: string;
  counter: Generated<string>;
  student_id: string | null;
  staff_id: string | null;
  wallet_id: string | null;
  pay_method: CanteenPayMethod;
  status: Generated<CanteenSaleStatus>;
  total_minor: Minor;
  tax_minor: MinorDefault;
  currency: string;
  sale_date: DateOnly;
  sold_at: Date | string;
  recorded_at: Generated<Date>;
  offline: Generated<boolean>;
  idempotency_key: string;
  override_reason: string | null;
  overridden: TextArray;
  fee_invoice_id: string | null;
  voided_at: Timestamp | null;
  void_reason: string | null;
  settled_at: Timestamp | null;
  by_user_id: string;
}

export interface CanteenSaleLineTable {
  id: Id;
  tenant_id: string;
  sale_id: string;
  item_id: string;
  name: string;
  quantity: number;
  unit_price_minor: Minor;
  tax_rate_bp: Generated<number>;
  amount_minor: Minor;
  tax_minor: MinorDefault;
}

export interface CanteenPreorderTable {
  id: Id;
  tenant_id: string;
  menu_id: string;
  sale_id: string;
  student_id: string | null;
  staff_id: string | null;
  status: Generated<CanteenPreorderStatus>;
  placed_by_user_id: string;
  placed_at: Generated<Date>;
  collected_at: Timestamp | null;
  closed_at: Timestamp | null;
}

export interface CanteenRefundTable {
  id: Id;
  tenant_id: string;
  wallet_id: string;
  amount_minor: Minor;
  currency: string;
  method: 'cash' | 'bank_transfer';
  reference: string | null;
  reason: string;
  by_user_id: string;
  created_at: CreatedAt;
}

export interface CanteenWalletEntryTable {
  id: Id;
  tenant_id: string;
  wallet_id: string;
  kind: CanteenEntryKind;
  amount_minor: Minor;
  offline: Generated<boolean>;
  sale_id: string | null;
  topup_id: string | null;
  refund_id: string | null;
  by_user_id: string | null;
  at: Generated<Date>;
}

export interface CanteenBalanceCheckTable {
  id: Id;
  tenant_id: string;
  checked_on: DateOnly;
  currency: string;
  wallets_minor: Minor;
  entries_minor: Minor;
  ledger_minor: Minor;
  created_at: CreatedAt;
}

export interface RegionDatabase {
  'identity.user_account': UserAccountTable;
  'identity.mfa_factor': MfaFactorTable;
  'identity.session': SessionTable;
  'identity.mfa_challenge': MfaChallengeTable;
  'identity.otp_challenge': OtpChallengeTable;
  'identity.signup_challenge': SignupChallengeTable;
  'identity.used_assertion': UsedAssertionTable;
  'identity.security_event': SecurityEventTable;
  'identity.passkey': PasskeyTable;
  'identity.recovery_code': RecoveryCodeTable;
  'identity.webauthn_challenge': WebauthnChallengeTable;
  'app.tenant': TenantTable;
  'app.branch': BranchTable;
  'app.department': DepartmentTable;
  'app.academic_group': AcademicGroupTable;
  'app.subject': SubjectTable;
  'app.membership': MembershipTable;
  'app.student': StudentTable;
  'app.guardian_link': GuardianLinkTable;
  'app.role': RoleTable;
  'app.role_permission': RolePermissionTable;
  'app.role_assignment': RoleAssignmentTable;
  'app.delegated_grant': DelegatedGrantTable;
  'app.audit_log': AuditLogTable;
  'app.data_job': DataJobTable;
  'app.privacy_request': PrivacyRequestTable;
  'app.privacy_request_event': PrivacyRequestEventTable;
  'app.counter': CounterTable;
  'app.academic_year': AcademicYearTable;
  'app.term': TermTable;
  'app.holiday': HolidayTable;
  'app.room': RoomTable;
  'app.bell_schedule': BellScheduleTable;
  'app.period': PeriodTable;
  'app.student_enrolment': StudentEnrolmentTable;
  'app.guardian': GuardianTable;
  'app.student_guardian': StudentGuardianTable;
  'app.sibling_link': SiblingLinkTable;
  'app.staff': StaffMemberTable;
  'app.staff_subject': StaffSubjectTable;
  'app.document': DocumentTable;
  'app.admission_enquiry': AdmissionEnquiryTable;
  'app.admission_event': AdmissionEventTable;
  'app.certificate_template': CertificateTemplateTable;
  'app.issued_certificate': IssuedCertificateTable;
  'app.consent_purpose': ConsentPurposeTable;
  'app.consent_record': ConsentRecordTable;
  'app.timetable_slot': TimetableSlotTable;
  'app.substitution': SubstitutionTable;
  'app.attendance_setting': AttendanceSettingTable;
  'app.attendance_session': AttendanceSessionTable;
  'app.attendance_record': AttendanceRecordTable;
  'app.attendance_change': AttendanceChangeTable;
  'app.attendance_sync_op': AttendanceSyncOpTable;
  'app.recording': RecordingTable;
  'app.notification': NotificationTable;
  'app.grading_scheme': GradingSchemeTable;
  'app.grading_scheme_version': GradingSchemeVersionTable;
  'app.report_card_template': ReportCardTemplateTable;
  'app.result_setting': ResultSettingTable;
  'app.assessment': AssessmentTable;
  'app.assessment_component': AssessmentComponentTable;
  'app.mark_sheet': MarkSheetTable;
  'app.mark': MarkTable;
  'app.result_set': ResultSetTable;
  'app.result_set_assessment': ResultSetAssessmentTable;
  'app.result': ResultTable;
  'app.result_remark': ResultRemarkTable;
  'app.result_signoff': ResultSignoffTable;
  'app.result_hold': ResultHoldTable;
  'app.report_card': ReportCardTable;
  'app.question': QuestionTable;
  'app.online_test': OnlineTestTable;
  'app.online_test_question': OnlineTestQuestionTable;
  'app.online_test_attempt': OnlineTestAttemptTable;
  'app.fee_setting': FeeSettingTable;
  'app.fee_head': FeeHeadTable;
  'app.fee_structure': FeeStructureTable;
  'app.fee_instalment': FeeInstalmentTable;
  'app.fee_structure_line': FeeStructureLineTable;
  'app.concession_type': ConcessionTypeTable;
  'app.student_concession': StudentConcessionTable;
  'app.fee_invoice': FeeInvoiceTable;
  'app.fee_invoice_line': FeeInvoiceLineTable;
  'app.receipt_counter': ReceiptCounterTable;
  'app.gateway_account': GatewayAccountTable;
  'app.fee_checkout': FeeCheckoutTable;
  'app.fee_payment': FeePaymentTable;
  'app.fee_allocation': FeeAllocationTable;
  'app.fee_refund': FeeRefundTable;
  'app.fee_webhook_event': FeeWebhookEventTable;
  'app.simulated_gateway_txn': SimulatedGatewayTxnTable;
  'app.reconciliation_run': ReconciliationRunTable;
  'app.reconciliation_item': ReconciliationItemTable;
  'app.ledger_account': LedgerAccountTable;
  'app.ledger_entry': LedgerEntryTable;
  'app.ledger_posting': LedgerPostingTable;
  'app.platform_balance': PlatformBalanceTable;
  'app.deposit': DepositTable;
  'app.expense': ExpenseTable;
  'app.payout': PayoutTable;
  'app.comms_setting': CommsSettingTable;
  'app.office_hours': OfficeHoursTable;
  'app.stored_file': StoredFileTable;
  'app.notice': NoticeTable;
  'app.notice_read': NoticeReadTable;
  'app.class_feed': ClassFeedTable;
  'app.conversation': ConversationTable;
  'app.chat_message': ChatMessageTable;
  'app.push_subscription': PushSubscriptionTable;
  'app.message_credit': MessageCreditTable;
  'app.credit_txn': CreditTxnTable;
  'app.calendar_event': CalendarEventTable;
  'app.ptm_slot': PtmSlotTable;
  'app.assignment': AssignmentTable;
  'app.assignment_submission': AssignmentSubmissionTable;
  'app.material': MaterialTable;
  'app.ops_setting': OpsSettingTable;
  'app.service_task': ServiceTaskTable;
  'app.service_task_event': ServiceTaskEventTable;
  'app.visitor': VisitorTable;
  'app.report_schedule': ReportScheduleTable;
  'app.report_run': ReportRunTable;
  'app.live_setting': LiveSettingTable;
  'app.live_session': LiveSessionTable;
  'app.live_presence': LivePresenceTable;
  'app.live_quality': LiveQualityTable;
  'app.board_event': BoardEventTable;
  'app.live_chat': LiveChatTable;
  'app.media_track': MediaTrackTable;
  'app.hr_setting': HrSettingTable;
  'app.shift': ShiftTable;
  'app.branch_geofence': BranchGeofenceTable;
  'app.staff_attendance': StaffAttendanceTable;
  'app.leave_type': LeaveTypeTable;
  'app.leave_balance': LeaveBalanceTable;
  'app.leave_request': LeaveRequestTable;
  'app.pay_profile': PayProfileTable;
  'app.salary_structure': SalaryStructureTable;
  'app.payroll_run': PayrollRunTable;
  'app.payslip': PayslipTable;
  'app.appraisal': AppraisalTable;
  'app.vehicle': VehicleTable;
  'app.device': DeviceTable;
  'app.api_key': ApiKeyTable;
  'app.tenant_route': TenantRouteTable;
  'app.legal_acceptance': LegalAcceptanceTable;
  'app.device_enrolment': DeviceEnrolmentTable;
  'app.device_punch': DevicePunchTable;
  'app.transport_route': TransportRouteTable;
  'app.route_stop': RouteStopTable;
  'app.transport_assignment': TransportAssignmentTable;
  'app.transport_charge': TransportChargeTable;
  'app.trip': TripTable;
  'app.trip_position': TripPositionTable;
  'app.trip_stop_event': TripStopEventTable;
  'app.trip_boarding': TripBoardingTable;
  'app.hostel': HostelTable;
  'app.hostel_room': HostelRoomTable;
  'app.hostel_bed': HostelBedTable;
  'app.hostel_allocation': HostelAllocationTable;
  'app.hostel_charge': HostelChargeTable;
  'app.hostel_roll_call': HostelRollCallTable;
  'app.hostel_roll_entry': HostelRollEntryTable;
  'app.library_setting': LibrarySettingTable;
  'app.library_title': LibraryTitleTable;
  'app.library_copy': LibraryCopyTable;
  'app.library_loan': LibraryLoanTable;
  'app.inventory_item': InventoryItemTable;
  'app.inventory_purchase': InventoryPurchaseTable;
  'app.inventory_purchase_line': InventoryPurchaseLineTable;
  'app.inventory_movement': InventoryMovementTable;
  'app.canteen_setting': CanteenSettingTable;
  'app.canteen_item': CanteenItemTable;
  'app.canteen_menu': CanteenMenuTable;
  'app.canteen_menu_item': CanteenMenuItemTable;
  'app.canteen_wallet': CanteenWalletTable;
  'app.canteen_topup': CanteenTopupTable;
  'app.canteen_sale': CanteenSaleTable;
  'app.canteen_sale_line': CanteenSaleLineTable;
  'app.canteen_preorder': CanteenPreorderTable;
  'app.canteen_refund': CanteenRefundTable;
  'app.canteen_wallet_entry': CanteenWalletEntryTable;
  'app.canteen_balance_check': CanteenBalanceCheckTable;
}

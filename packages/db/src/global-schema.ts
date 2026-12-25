import type { ColumnType, Generated } from 'kysely';

/**
 * Typed table map for the control-plane database (migrations/global).
 * Hand-written to match the migrations, like schema.ts for the regions.
 */
type Timestamp = ColumnType<Date, Date | string | undefined, Date | string>;
type CreatedAt = ColumnType<Date, Date | string | undefined, never>;
type Id = Generated<string>;
type Region = 'in' | 'us';
type BigintColumn = ColumnType<string, number | string | undefined, number | string>;

export interface PersonTable {
  id: Id;
  home_region: Region;
  created_at: CreatedAt;
}

export interface PersonIdentifierTable {
  identifier_hmac: string;
  person_id: string;
  kind: 'email' | 'phone';
  created_at: CreatedAt;
}

export interface PersonRegionTable {
  person_id: string;
  region: Region;
  created_at: CreatedAt;
}

export interface PersonSsoTable {
  provider: 'google' | 'microsoft';
  subject_hmac: string;
  person_id: string;
  created_at: CreatedAt;
}

export interface SsoStateTable {
  state_hash: string;
  provider: 'google' | 'microsoft';
  nonce: string;
  code_verifier: string;
  return_to: string | null;
  expires_at: Date;
  created_at: CreatedAt;
}

export interface TenantDirectoryTable {
  tenant_id: string;
  region: Region;
  placement: Generated<'shared' | 'dedicated_schema' | 'dedicated_db'>;
  subdomain: string;
  custom_domain: string | null;
  org_type: string;
  status: Generated<'provisioning' | 'active' | 'suspended' | 'deleted'>;
  name: string | null;
  country: string | null;
  plan_key: string | null;
  is_demo: Generated<boolean>;
  subscription_state: BillingStateValue | null;
  created_at: CreatedAt;
  updated_at: Timestamp;
}

export interface EdgeSessionTable {
  id: Id;
  person_id: string;
  token_hash: string;
  amr: string[];
  user_agent: string | null;
  ip: string | null;
  created_at: CreatedAt;
  last_seen_at: Timestamp;
  expires_at: Timestamp;
  revoked_at: Timestamp | null;
}

export type StaffStatus = 'invited' | 'active' | 'disabled';

export interface StaffTable {
  id: Id;
  email: string;
  display_name: string;
  status: Generated<StaffStatus>;
  password_hash: string | null;
  created_at: CreatedAt;
  updated_at: Timestamp;
  last_sign_in_at: Timestamp | null;
}

export interface StaffInviteTable {
  id: Id;
  staff_id: string;
  token_hash: string;
  invited_by: string | null;
  expires_at: Timestamp;
  accepted_at: Timestamp | null;
  revoked_at: Timestamp | null;
  created_at: CreatedAt;
}

export interface StaffTotpTable {
  staff_id: string;
  secret_encrypted: string;
  confirmed_at: Timestamp | null;
  last_used_step: BigintColumn | null;
  created_at: CreatedAt;
}

export interface StaffPasskeyTable {
  id: Id;
  staff_id: string;
  credential_id: string;
  public_key: Buffer;
  counter: BigintColumn;
  transports: Generated<string[]>;
  name: Generated<string>;
  created_at: CreatedAt;
  last_used_at: Timestamp | null;
}

export interface StaffRecoveryCodeTable {
  staff_id: string;
  code_hash: string;
  used_at: Timestamp | null;
  created_at: CreatedAt;
}

export interface StaffSsoTable {
  provider: 'google' | 'microsoft';
  subject: string;
  staff_id: string;
  created_at: CreatedAt;
}

export interface StaffSessionTable {
  id: Id;
  staff_id: string;
  token_hash: string;
  amr: string[];
  user_agent: string | null;
  ip: string | null;
  created_at: CreatedAt;
  last_seen_at: Timestamp;
  expires_at: Timestamp;
  revoked_at: Timestamp | null;
}

export interface AuthChallengeTable {
  id: Id;
  purpose: 'mfa' | 'webauthn_register' | 'sso';
  staff_id: string | null;
  token_hash: string | null;
  payload: ColumnType<
    Record<string, unknown>,
    Record<string, unknown> | string | undefined,
    Record<string, unknown> | string
  >;
  attempts: Generated<number>;
  expires_at: Timestamp;
  consumed_at: Timestamp | null;
  created_at: CreatedAt;
}

export interface PlatformRoleTable {
  id: Id;
  template_key: string | null;
  name: string;
  description: Generated<string>;
  is_system: Generated<boolean>;
  enabled: Generated<boolean>;
  created_at: CreatedAt;
  updated_at: Timestamp;
}

export interface PlatformRolePermissionTable {
  role_id: string;
  permission_key: string;
}

export interface StaffRoleTable {
  staff_id: string;
  role_id: string;
  granted_by: string | null;
  granted_at: CreatedAt;
}

export interface FeatureFlagTable {
  key: string;
  description: Generated<string>;
  default_enabled: Generated<boolean>;
  archived_at: Timestamp | null;
  created_at: CreatedAt;
  updated_at: Timestamp;
}

export type FlagRuleKind = 'tenant' | 'plan' | 'org_type' | 'percentage';

export interface FeatureFlagRuleTable {
  id: Id;
  flag_key: string;
  kind: FlagRuleKind;
  value: string | null;
  percent: number | null;
  enabled: boolean;
  created_by: string | null;
  created_at: CreatedAt;
}

export type ImpersonationStatus =
  'pending' | 'approved' | 'rejected' | 'cancelled' | 'active' | 'ended' | 'expired';

export interface ImpersonationTable {
  id: Id;
  requested_by: string;
  tenant_id: string;
  region: Region;
  target_person_id: string;
  target_identifier_masked: string;
  ticket_ref: string;
  reason: string;
  duration_minutes: number;
  status: Generated<ImpersonationStatus>;
  decided_by: string | null;
  decided_at: Timestamp | null;
  decision_note: string | null;
  started_at: Timestamp | null;
  ends_at: Timestamp | null;
  ended_at: Timestamp | null;
  ended_by: string | null;
  end_reason: string | null;
  created_at: CreatedAt;
}

export type BreakGlassStatus = 'pending' | 'approved' | 'rejected' | 'cancelled' | 'revoked';

export interface BreakGlassTable {
  id: Id;
  requested_by: string;
  tenant_id: string;
  ticket_ref: string;
  reason: string;
  duration_minutes: number;
  status: Generated<BreakGlassStatus>;
  decided_by: string | null;
  decided_at: Timestamp | null;
  decision_note: string | null;
  expires_at: Timestamp | null;
  revoked_at: Timestamp | null;
  revoked_by: string | null;
  created_at: CreatedAt;
}

export interface PlatformAuditLogTable {
  seq: string;
  occurred_at: Date;
  actor_type: 'staff' | 'system';
  actor_staff_id: string | null;
  actor_label: string | null;
  action: string;
  target_type: string | null;
  target_id: string | null;
  tenant_id: string | null;
  metadata: Record<string, unknown>;
  ip: string | null;
  prev_hash: Buffer | null;
  hash: Buffer;
}

// ------------------------------------------------------------ billing (Phase 3)

/** numeric(18,8) comes back from pg as a string; keep it exact. */
type Numeric = ColumnType<string, string, string>;
type Money = ColumnType<string, bigint | number | string, bigint | number | string>;
type MoneyDefault = ColumnType<
  string,
  bigint | number | string | undefined,
  bigint | number | string
>;
type Json<T> = ColumnType<T, string, string>;
export type BillingStateValue =
  | 'trialing'
  | 'complimentary'
  | 'active'
  | 'past_due'
  | 'read_only'
  | 'suspended'
  | 'cancelled'
  | 'deleted';
export type CycleValue = 'monthly' | 'annual';
export type GatewayValue = 'razorpay' | 'stripe';
export type PaymentGatewayValue = GatewayValue | 'simulated';
export type TaxRegimeValue = 'gst_in' | 'us_sales_tax' | 'export_lut' | 'none';

export interface BillingSettingTable {
  key: string;
  value: Json<unknown>;
  updated_at: Timestamp;
  updated_by: string | null;
}

export interface BillingEntityTable {
  key: string;
  legal_name: string;
  address: string;
  country: string;
  state_code: string | null;
  gstin: string | null;
  lut_arn: string | null;
  tax_id: string | null;
  sac_code: Generated<string>;
  invoice_prefix: string;
  credit_note_prefix: string;
  updated_at: Timestamp;
}

export interface CountryProfileTable {
  country: string;
  name: string;
  currency: string;
  region: Region;
  gateway: GatewayValue;
  billing_entity_key: string;
  tax_regime: TaxRegimeValue;
  fx_source: Generated<'frankfurter' | 'manual'>;
  rounding_increment_minor: MoneyDefault;
  rounding_mode: Generated<'nearest' | 'up' | 'down'>;
  active: Generated<boolean>;
  updated_at: Timestamp;
}

export interface PlanTable {
  key: string;
  name: string;
  description: Generated<string>;
  modules: Generated<string[]>;
  features: Generated<string[]>;
  limits: Json<Record<string, number | null>>;
  min_billed_students: Generated<number>;
  grace_days: Generated<number>;
  read_only_days: Generated<number>;
  is_public: Generated<boolean>;
  sort: Generated<number>;
  archived_at: Timestamp | null;
  created_at: CreatedAt;
  updated_at: Timestamp;
}

export interface PlanPriceTable {
  id: Id;
  plan_key: string;
  cycle: CycleValue;
  slab_min: number;
  slab_max: number | null;
  unit_usd_minor: ColumnType<
    string | null,
    bigint | number | string | null | undefined,
    bigint | number | string | null
  >;
  updated_at: Timestamp;
}

export interface AddonTable {
  key: string;
  name: string;
  description: Generated<string>;
  kind: 'recurring' | 'one_time';
  unit_label: string;
  monthly_usd_minor: ColumnType<
    string | null,
    bigint | number | string | null | undefined,
    bigint | number | string | null
  >;
  annual_usd_minor: ColumnType<
    string | null,
    bigint | number | string | null | undefined,
    bigint | number | string | null
  >;
  one_time_usd_minor: ColumnType<
    string | null,
    bigint | number | string | null | undefined,
    bigint | number | string | null
  >;
  grants: Json<{
    modules?: string[];
    features?: string[];
    limits?: Record<string, number>;
    credits?: Record<string, number>;
  }>;
  plans: string[] | null;
  archived_at: Timestamp | null;
  updated_at: Timestamp;
}

export interface CountryPriceOverrideTable {
  country: string;
  plan_price_id: string;
  unit_minor: Money;
  updated_at: Timestamp;
}

export interface FxRateTable {
  id: Id;
  rate_date: ColumnType<Date, Date | string, Date | string>;
  base: Generated<string>;
  quote: string;
  rate: Numeric;
  source: 'frankfurter' | 'manual';
  fetched_at: CreatedAt;
  created_by: string | null;
}

export interface CouponTable {
  id: Id;
  code: string;
  name: string;
  kind: 'percent' | 'flat';
  percent_off_bp: number | null;
  amount_off_usd_minor: ColumnType<
    string | null,
    bigint | number | string | null | undefined,
    bigint | number | string | null
  >;
  duration: 'once' | 'repeating' | 'forever';
  duration_cycles: number | null;
  plans: string[] | null;
  tenant_id: string | null;
  campaign: string | null;
  expires_at: Timestamp | null;
  max_redemptions: number | null;
  redemptions: Generated<number>;
  active: Generated<boolean>;
  created_by: string | null;
  created_at: CreatedAt;
}

export interface BillingAccountTable {
  tenant_id: string;
  region: Region;
  country: string;
  currency: string;
  legal_name: string;
  address_line1: string | null;
  address_line2: string | null;
  city: string | null;
  state_code: string | null;
  postal_code: string | null;
  gstin: string | null;
  billing_email: string | null;
  billing_phone: string | null;
  gateway: GatewayValue;
  gateway_customer_ref: string | null;
  created_at: CreatedAt;
  updated_at: Timestamp;
}

export interface PaymentMethodTable {
  id: Id;
  tenant_id: string;
  gateway: PaymentGatewayValue;
  kind: string;
  label: string;
  mandate_ref: string;
  customer_ref: string | null;
  status: Generated<'active' | 'revoked'>;
  simulated_outcome: 'succeed' | 'decline' | null;
  created_at: CreatedAt;
}

export interface SubscriptionTable {
  id: Id;
  tenant_id: string;
  plan_key: string;
  cycle: Generated<CycleValue>;
  state: BillingStateValue;
  version: ColumnType<string, number | string | undefined, number | string>;
  trial_ends_at: Timestamp | null;
  current_period_start: Timestamp | null;
  current_period_end: Timestamp | null;
  period_fx_rate_id: string | null;
  period_fx_rate: ColumnType<string | null, string | null | undefined, string | null>;
  recurring_minor: ColumnType<
    string | null,
    bigint | number | string | null | undefined,
    bigint | number | string | null
  >;
  billed_students: number | null;
  cancel_at_period_end: Generated<boolean>;
  pending_plan_key: string | null;
  pending_cycle: CycleValue | null;
  coupon_id: string | null;
  coupon_cycles_used: Generated<number>;
  payment_method_id: string | null;
  past_due_since: Timestamp | null;
  next_retry_at: Timestamp | null;
  read_only_since: Timestamp | null;
  suspended_since: Timestamp | null;
  over_cap_since: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  upgrade_prompted_at: Timestamp | null;
  state_changed_at: Timestamp;
  created_at: CreatedAt;
  updated_at: Timestamp;
}

export interface SubscriptionAddonTable {
  subscription_id: string;
  addon_key: string;
  quantity: number;
}

export interface ComplimentaryGrantTable {
  id: Id;
  tenant_id: string;
  granted_by: string | null;
  starts_at: Timestamp;
  ends_at: Timestamp | null;
  reason: string;
  revoked_at: Timestamp | null;
  revoked_by: string | null;
  created_at: CreatedAt;
}

export interface StoredPriceLine {
  kind: 'plan' | 'addon' | 'proration' | 'discount';
  code: string;
  description: string;
  quantity: number;
  unitMinor: string;
  amountMinor: string;
  unitUsdMinor: string | null;
}

export interface QuoteTable {
  id: Id;
  tenant_id: string;
  purpose: 'purchase' | 'upgrade' | 'addon';
  plan_key: string;
  cycle: CycleValue;
  students: number;
  currency: string;
  fx_rate_id: string | null;
  fx_rate: Numeric;
  lines: Json<StoredPriceLine[]>;
  recurring_minor: Money;
  subtotal_minor: Money;
  tax_minor: Money;
  total_minor: Money;
  expires_at: Timestamp;
  accepted_at: Timestamp | null;
  created_at: CreatedAt;
  /** Phase 9: the one-time add-on a quote with purpose `addon` buys. */
  addon_key: string | null;
  addon_quantity: number | null;
}

/** Phase 9 (ADR 0011 §5): credits owed to a tenant until its region confirms them. */
export interface CreditGrantTable {
  id: Id;
  tenant_id: string;
  channel: 'sms' | 'whatsapp';
  amount: number;
  source: 'purchase' | 'grant';
  invoice_id: string | null;
  staff_id: string | null;
  reason: string | null;
  created_at: CreatedAt;
  pushed_at: Timestamp | null;
}

export interface PartySnapshot {
  legalName: string;
  address: string;
  gstin?: string | null;
  stateCode?: string | null;
  country: string;
  email?: string | null;
  lutArn?: string | null;
  taxId?: string | null;
}

export type InvoiceStatus = 'draft' | 'open' | 'paid' | 'void' | 'uncollectible';

export interface InvoiceTable {
  id: Id;
  tenant_id: string;
  subscription_id: string | null;
  entity_key: string;
  number: string | null;
  kind: 'purchase' | 'renewal' | 'upgrade' | 'addon';
  status: Generated<InvoiceStatus>;
  currency: string;
  fx_rate_id: string | null;
  fx_rate: Numeric;
  fx_rate_date: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  fx_source: string | null;
  period_start: Timestamp | null;
  period_end: Timestamp | null;
  plan_key: string | null;
  cycle: CycleValue | null;
  students: number | null;
  regime: TaxRegimeValue;
  place_of_supply: string | null;
  sac: string | null;
  supplier: Json<PartySnapshot>;
  customer: Json<PartySnapshot>;
  notes: Generated<string[]>;
  subtotal_minor: Money;
  discount_minor: MoneyDefault;
  taxable_minor: Money;
  tax_minor: Money;
  total_minor: Money;
  usd_total_minor: Money;
  amount_paid_minor: MoneyDefault;
  amount_credited_minor: MoneyDefault;
  tax_calculation_ref: string | null;
  quote_id: string | null;
  attempt_count: Generated<number>;
  issued_at: Timestamp | null;
  due_at: Timestamp | null;
  paid_at: Timestamp | null;
  voided_at: Timestamp | null;
  created_at: CreatedAt;
}

export interface InvoiceLineTable {
  invoice_id: string;
  position: number;
  kind: 'plan' | 'addon' | 'proration' | 'discount';
  code: string;
  description: string;
  quantity: number;
  unit_minor: Money;
  amount_minor: Money;
  unit_usd_minor: ColumnType<
    string | null,
    bigint | number | string | null | undefined,
    bigint | number | string | null
  >;
}

export interface InvoiceTaxTable {
  invoice_id: string;
  position: number;
  kind: 'CGST' | 'SGST' | 'UTGST' | 'IGST' | 'SALES_TAX';
  rate_bp: number;
  amount_minor: Money;
  label: string;
}

export interface CreditNoteTable {
  id: Id;
  invoice_id: string;
  tenant_id: string;
  number: string;
  reason: string;
  taxable_minor: Money;
  tax_minor: Money;
  total_minor: Money;
  tax_lines: Json<Array<{ kind: string; rateBp: number; amountMinor: string; label: string }>>;
  refund: Generated<boolean>;
  refund_ref: string | null;
  status: 'issued' | 'refunded' | 'refund_failed';
  issued_by: string | null;
  issued_at: CreatedAt;
}

export interface PaymentTable {
  id: Id;
  invoice_id: string;
  tenant_id: string;
  gateway: PaymentGatewayValue;
  gateway_ref: string | null;
  status: 'pending' | 'succeeded' | 'failed' | 'refunded';
  amount_minor: Money;
  currency: string;
  method_label: string | null;
  failure_reason: string | null;
  attempt: Generated<number>;
  idempotency_key: string;
  created_at: CreatedAt;
  settled_at: Timestamp | null;
}

export interface CheckoutTable {
  id: Id;
  tenant_id: string;
  invoice_id: string;
  gateway: PaymentGatewayValue;
  gateway_ref: string | null;
  url: string;
  status: Generated<'open' | 'completed' | 'failed' | 'expired'>;
  return_url: string;
  created_at: CreatedAt;
  completed_at: Timestamp | null;
}

export interface WebhookEventTable {
  gateway: string;
  event_id: string;
  kind: string;
  received_at: CreatedAt;
}

export interface DocumentSequenceTable {
  entity_key: string;
  series: 'invoice' | 'credit_note';
  fy: string;
  last_value: Generated<number>;
}

export interface UsageSnapshotTable {
  tenant_id: string;
  taken_on: ColumnType<Date, Date | string, Date | string>;
  active_students: number;
  staff: number;
  branches: number;
  taken_at: Timestamp;
}

export interface BillingEventTable {
  id: Generated<string>;
  tenant_id: string;
  subscription_id: string | null;
  kind: string;
  from_state: string | null;
  to_state: string | null;
  reason: string | null;
  metadata: ColumnType<Record<string, unknown>, string | undefined, string>;
  actor_staff_id: string | null;
  at: ColumnType<Date, Date | string | undefined, never>;
}

export interface BillingNotificationTable {
  id: Id;
  tenant_id: string;
  kind: string;
  ref: string;
  channel: 'email' | 'sms' | 'whatsapp';
  recipient: string;
  sent_at: CreatedAt;
}

export interface TenantCreditTable {
  id: Id;
  tenant_id: string;
  kind: 'sms' | 'whatsapp';
  delta: number;
  reason: string;
  ref: string | null;
  created_at: CreatedAt;
}

export interface BillingJobTable {
  name: string;
  last_run_on: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  last_run_at: Timestamp | null;
}

// ------------------------------------------------------------------ Phase 4 (ADR 0006)

export type TicketPriority = 'P1' | 'P2' | 'P3' | 'P4';
export type TicketCategory =
  'how_to' | 'account' | 'billing' | 'configuration' | 'data_fix' | 'bug' | 'other';
export type TicketStatus = 'new' | 'open' | 'pending_tenant' | 'escalated' | 'resolved' | 'closed';
export type TicketChannel = 'in_app' | 'email' | 'whatsapp' | 'phone' | 'staff';
type JsonObject = Record<string, unknown>;
type JsonColumn<T> = ColumnType<T, T | string | undefined, T | string>;

export interface SupportSettingTable {
  key: string;
  value: unknown;
  updated_at: Timestamp;
}

export interface SupportCalendarTable {
  key: string;
  name: string;
  country: string | null;
  is_country_default: Generated<boolean>;
  hours: JsonColumn<Record<string, Array<[string, string]>>>;
  updated_at: Timestamp;
}

export interface SupportHolidayTable {
  calendar_key: string;
  day: ColumnType<Date, Date | string, Date | string>;
  name: string;
}

export interface SlaPolicyTable {
  id: Id;
  name: string;
  plan_key: string | null;
  country: string | null;
  tenant_id: string | null;
  calendar_key: string | null;
  channels: Generated<string[]>;
  first_response_minutes: number;
  p1_response_minutes: number;
  p1_24x7: Generated<boolean>;
  resolution_minutes: number | null;
  updated_at: Timestamp;
}

export interface SupportQueueTable {
  key: string;
  name: string;
  tier: 'L1' | 'L2' | 'L3';
  description: Generated<string>;
  categories: Generated<string[]>;
  active: Generated<boolean>;
  sort: Generated<number>;
}

export interface TicketTable {
  id: Id;
  number: ColumnType<string, never, never>;
  tenant_id: string | null;
  region: Region | null;
  tenant_name: string | null;
  plan_key: string | null;
  country: string | null;
  tenant_timezone: Generated<string>;
  requester_person_id: string | null;
  requester_user_id: string | null;
  requester_name: string;
  requester_email: string | null;
  requester_phone: string | null;
  requester_roles: Generated<string[]>;
  channel: TicketChannel;
  subject: string;
  category: TicketCategory;
  priority: Generated<TicketPriority>;
  status: Generated<TicketStatus>;
  queue_key: string;
  previous_queue_key: string | null;
  assignee_staff_id: string | null;
  sla_policy_id: string | null;
  sla_segment_start: Timestamp;
  sla_elapsed_minutes: Generated<number>;
  sla_paused_at: Timestamp | null;
  first_responded_at: Timestamp | null;
  first_response_due_at: Timestamp | null;
  first_response_breached_at: Timestamp | null;
  resolution_due_at: Timestamp | null;
  resolution_breached_at: Timestamp | null;
  reply_token: Generated<string>;
  related_ticket_id: string | null;
  escalated_at: Timestamp | null;
  resolved_at: Timestamp | null;
  closed_at: Timestamp | null;
  reopened_count: Generated<number>;
  csat_score: number | null;
  csat_comment: string | null;
  csat_at: Timestamp | null;
  csat_token_hash: string | null;
  last_requester_message_at: Timestamp | null;
  last_staff_reply_at: Timestamp | null;
  created_at: CreatedAt;
  updated_at: Timestamp;
}

export interface TicketAttachment {
  region: Region;
  key: string;
  name: string;
  size: number;
  contentType: string;
}

export interface TicketMessageTable {
  id: Id;
  ticket_id: string;
  kind: 'requester' | 'reply' | 'note';
  author_staff_id: string | null;
  author_name: string;
  body: string;
  channel: TicketChannel;
  external_id: string | null;
  attachments: Generated<TicketAttachment[]>;
  created_at: CreatedAt;
}

export interface TicketEventTable {
  id: ColumnType<string, never, never>;
  ticket_id: string;
  kind: string;
  from_value: string | null;
  to_value: string | null;
  actor_staff_id: string | null;
  data: Generated<JsonObject>;
  at: Timestamp;
}

export interface CannedReplyTable {
  id: Id;
  title: string;
  body: string;
  queue_key: string | null;
  active: Generated<boolean>;
  updated_by: string | null;
  updated_at: Timestamp;
}

export type IssueStatusCategory = 'todo' | 'in_progress' | 'done' | 'cancelled';

export interface IssueLinkTable {
  id: Id;
  ticket_id: string;
  tracker: 'linear' | 'jira' | 'simulated';
  external_id: string;
  key: string;
  url: string;
  title: string;
  status: string;
  status_category: IssueStatusCategory;
  synced_at: Timestamp;
  created_by: string | null;
  created_at: CreatedAt;
}

export interface KbArticleTable {
  id: Id;
  slug: string;
  title: string;
  summary: Generated<string>;
  body: string;
  category: Generated<string>;
  audience: Generated<'public' | 'tenant' | 'internal'>;
  status: Generated<'draft' | 'published' | 'archived'>;
  helpful_yes: Generated<number>;
  helpful_no: Generated<number>;
  published_at: Timestamp | null;
  updated_by: string | null;
  created_at: CreatedAt;
  updated_at: Timestamp;
  search: ColumnType<string, never, never>;
}

export interface AnnouncementSegment {
  regions?: Region[];
  countries?: string[];
  plans?: string[];
  orgTypes?: string[];
  states?: string[];
  tenantIds?: string[];
}

export interface AnnouncementTable {
  id: Id;
  title: string;
  body: string;
  kind: 'info' | 'maintenance' | 'feature';
  channels: Array<'banner' | 'email'>;
  segment: Generated<AnnouncementSegment>;
  starts_at: Timestamp;
  ends_at: Timestamp | null;
  published_at: Timestamp | null;
  cancelled_at: Timestamp | null;
  emailed_at: Timestamp | null;
  created_by: string | null;
  created_at: CreatedAt;
  updated_at: Timestamp;
}

export interface AnnouncementDeliveryTable {
  announcement_id: string;
  tenant_id: string;
  status: Generated<'pending' | 'sent' | 'failed' | 'skipped'>;
  recipients: Generated<number>;
  attempts: Generated<number>;
  error: string | null;
  updated_at: Timestamp;
}

export interface StatusComponentTable {
  key: string;
  name: string;
  description: Generated<string>;
  region: Region | null;
  sort: Generated<number>;
  active: Generated<boolean>;
}

export type IncidentStatus =
  | 'investigating'
  | 'identified'
  | 'monitoring'
  | 'resolved'
  | 'scheduled'
  | 'in_progress'
  | 'completed';
export type IncidentImpact = 'none' | 'minor' | 'major' | 'critical';

export interface StatusIncidentTable {
  id: Id;
  kind: 'incident' | 'maintenance';
  title: string;
  status: IncidentStatus;
  impact: IncidentImpact;
  components: Generated<string[]>;
  scheduled_start: Timestamp | null;
  scheduled_end: Timestamp | null;
  started_at: Timestamp;
  resolved_at: Timestamp | null;
  created_by: string | null;
  created_at: CreatedAt;
  updated_at: Timestamp;
}

export interface StatusIncidentUpdateTable {
  id: Id;
  incident_id: string;
  status: string;
  body: string;
  created_by: string | null;
  created_at: CreatedAt;
}

export type DataRequestKind = 'tenant_export' | 'tenant_deletion' | 'dpdp_forward';
export type DataRequestStatus =
  | 'received'
  | 'awaiting_confirmation'
  | 'awaiting_approval'
  | 'scheduled'
  | 'in_progress'
  | 'completed'
  | 'rejected'
  | 'cancelled'
  | 'failed';

export interface DataRequestFile {
  key: string;
  size: number;
  sha256: string;
  expiresAt: string;
}

export interface DataRequestTable {
  id: Id;
  number: ColumnType<string, never, never>;
  tenant_id: string;
  region: Region;
  kind: DataRequestKind;
  status: Generated<DataRequestStatus>;
  requested_by_staff_id: string | null;
  requested_by_user_id: string | null;
  requester_name: string;
  due_at: Timestamp;
  details: Generated<JsonObject>;
  region_job_id: string | null;
  region_request_id: string | null;
  export_request_id: string | null;
  file: JsonColumn<DataRequestFile> | null;
  confirmed_at: Timestamp | null;
  approved_by_staff_id: string | null;
  approved_at: Timestamp | null;
  scheduled_for: Timestamp | null;
  completed_at: Timestamp | null;
  cancelled_at: Timestamp | null;
  created_at: CreatedAt;
  updated_at: Timestamp;
}

export interface DataRequestEventTable {
  id: ColumnType<string, never, never>;
  request_id: string;
  kind: string;
  actor_staff_id: string | null;
  data: Generated<JsonObject>;
  at: Timestamp;
}

export interface ScheduledJobTable {
  name: string;
  last_run_at: Timestamp | null;
}

export interface GlobalDatabase {
  'platform.person': PersonTable;
  'platform.person_identifier': PersonIdentifierTable;
  'platform.person_region': PersonRegionTable;
  'platform.person_sso': PersonSsoTable;
  'platform.sso_state': SsoStateTable;
  'platform.tenant_directory': TenantDirectoryTable;
  'platform.edge_session': EdgeSessionTable;
  'platform.staff': StaffTable;
  'platform.staff_invite': StaffInviteTable;
  'platform.staff_totp': StaffTotpTable;
  'platform.staff_passkey': StaffPasskeyTable;
  'platform.staff_recovery_code': StaffRecoveryCodeTable;
  'platform.staff_sso': StaffSsoTable;
  'platform.staff_session': StaffSessionTable;
  'platform.auth_challenge': AuthChallengeTable;
  'platform.role': PlatformRoleTable;
  'platform.role_permission': PlatformRolePermissionTable;
  'platform.staff_role': StaffRoleTable;
  'platform.feature_flag': FeatureFlagTable;
  'platform.feature_flag_rule': FeatureFlagRuleTable;
  'platform.impersonation': ImpersonationTable;
  'platform.break_glass': BreakGlassTable;
  'platform.audit_log': PlatformAuditLogTable;
  'platform.billing_setting': BillingSettingTable;
  'platform.billing_entity': BillingEntityTable;
  'platform.country_profile': CountryProfileTable;
  'platform.plan': PlanTable;
  'platform.plan_price': PlanPriceTable;
  'platform.addon': AddonTable;
  'platform.country_price_override': CountryPriceOverrideTable;
  'platform.fx_rate': FxRateTable;
  'platform.coupon': CouponTable;
  'platform.billing_account': BillingAccountTable;
  'platform.payment_method': PaymentMethodTable;
  'platform.subscription': SubscriptionTable;
  'platform.subscription_addon': SubscriptionAddonTable;
  'platform.complimentary_grant': ComplimentaryGrantTable;
  'platform.quote': QuoteTable;
  'platform.credit_grant': CreditGrantTable;
  'platform.invoice': InvoiceTable;
  'platform.invoice_line': InvoiceLineTable;
  'platform.invoice_tax': InvoiceTaxTable;
  'platform.credit_note': CreditNoteTable;
  'platform.payment': PaymentTable;
  'platform.checkout': CheckoutTable;
  'platform.webhook_event': WebhookEventTable;
  'platform.document_sequence': DocumentSequenceTable;
  'platform.usage_snapshot': UsageSnapshotTable;
  'platform.billing_event': BillingEventTable;
  'platform.billing_notification': BillingNotificationTable;
  'platform.tenant_credit': TenantCreditTable;
  'platform.billing_job': BillingJobTable;
  'platform.support_setting': SupportSettingTable;
  'platform.support_calendar': SupportCalendarTable;
  'platform.support_holiday': SupportHolidayTable;
  'platform.sla_policy': SlaPolicyTable;
  'platform.support_queue': SupportQueueTable;
  'platform.ticket': TicketTable;
  'platform.ticket_message': TicketMessageTable;
  'platform.ticket_event': TicketEventTable;
  'platform.canned_reply': CannedReplyTable;
  'platform.issue_link': IssueLinkTable;
  'platform.kb_article': KbArticleTable;
  'platform.announcement': AnnouncementTable;
  'platform.announcement_delivery': AnnouncementDeliveryTable;
  'platform.status_component': StatusComponentTable;
  'platform.status_incident': StatusIncidentTable;
  'platform.status_incident_update': StatusIncidentUpdateTable;
  'platform.data_request': DataRequestTable;
  'platform.data_request_event': DataRequestEventTable;
  'platform.scheduled_job': ScheduledJobTable;
}

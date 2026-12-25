import { sql, type Kysely } from 'kysely';

/**
 * Plans, pricing, subscriptions and billing (IMPLEMENTATION_PLAN Phase 3, ADR 0005).
 * Every table belongs to the control plane (edusaas_control). Amounts are bigint
 * minor units; FX rates are numeric(18,8). Documents snapshot every rate, price,
 * party and tax decision they used.
 *
 * Seeded: platform settings, two billing entities with PLACEHOLDER legal details
 * (the Super Admin must enter real ones before invoicing), India and US country
 * profiles, the draft's four plans with slab rows but no prices (the draft leaves
 * prices "TBD"; `pnpm db:seed` sets example prices locally), and the draft's add-ons.
 */
const TABLES = [
  'billing_setting',
  'billing_entity',
  'country_profile',
  'plan',
  'plan_price',
  'addon',
  'country_price_override',
  'fx_rate',
  'coupon',
  'billing_account',
  'payment_method',
  'subscription',
  'subscription_addon',
  'complimentary_grant',
  'quote',
  'invoice',
  'invoice_line',
  'invoice_tax',
  'credit_note',
  'payment',
  'checkout',
  'webhook_event',
  'document_sequence',
  'usage_snapshot',
  'billing_event',
  'billing_notification',
  'tenant_credit',
  'billing_job',
] as const;

const STATES = `'trialing', 'complimentary', 'active', 'past_due', 'read_only', 'suspended', 'cancelled', 'deleted'`;

export async function up(db: Kysely<unknown>): Promise<void> {
  const run = (q: ReturnType<typeof sql>) => q.execute(db);

  await run(sql`
    create table platform.billing_setting (
      key text primary key,
      value jsonb not null,
      updated_at timestamptz not null default now(),
      updated_by uuid references platform.staff (id) on delete set null
    )`);

  await run(sql`
    create table platform.billing_entity (
      key text primary key check (key ~ '^[a-z][a-z0-9_]{1,30}$'),
      legal_name text not null,
      address text not null,
      country char(2) not null,
      state_code text,
      gstin text,
      lut_arn text,
      tax_id text,
      sac_code text not null default '997331' check (sac_code ~ '^99[0-9]{4}$'),
      invoice_prefix text not null check (invoice_prefix ~ '^[A-Z0-9]{1,4}$'),
      credit_note_prefix text not null check (credit_note_prefix ~ '^[A-Z0-9]{1,4}$'),
      updated_at timestamptz not null default now(),
      check (invoice_prefix <> credit_note_prefix)
    )`);

  await run(sql`
    create table platform.country_profile (
      country char(2) primary key check (country ~ '^[A-Z]{2}$'),
      name text not null,
      currency char(3) not null check (currency ~ '^[A-Z]{3}$'),
      region text not null check (region in ('in', 'us')),
      gateway text not null check (gateway in ('razorpay', 'stripe')),
      billing_entity_key text not null references platform.billing_entity (key),
      tax_regime text not null check (tax_regime in ('gst_in', 'us_sales_tax', 'export_lut', 'none')),
      fx_source text not null default 'frankfurter' check (fx_source in ('frankfurter', 'manual')),
      rounding_increment_minor bigint not null default 1 check (rounding_increment_minor >= 1),
      rounding_mode text not null default 'nearest' check (rounding_mode in ('nearest', 'up', 'down')),
      active boolean not null default true,
      updated_at timestamptz not null default now()
    )`);

  await run(sql`
    create table platform.plan (
      key text primary key check (key ~ '^[a-z][a-z0-9_]{1,30}$'),
      name text not null check (length(name) between 1 and 60),
      description text not null default '',
      modules text[] not null default '{}',
      features text[] not null default '{}',
      limits jsonb not null default '{}',
      min_billed_students int not null default 0 check (min_billed_students >= 0),
      grace_days int not null default 14 check (grace_days between 0 and 90),
      read_only_days int not null default 30 check (read_only_days between 0 and 365),
      is_public boolean not null default true,
      sort int not null default 0,
      archived_at timestamptz,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    )`);

  await run(sql`
    create table platform.plan_price (
      id uuid primary key default gen_random_uuid(),
      plan_key text not null references platform.plan (key) on delete cascade,
      cycle text not null check (cycle in ('monthly', 'annual')),
      slab_min int not null check (slab_min >= 0),
      slab_max int check (slab_max is null or slab_max >= slab_min),
      -- NULL: custom price, quoted by sales.
      unit_usd_minor bigint check (unit_usd_minor is null or unit_usd_minor >= 0),
      updated_at timestamptz not null default now(),
      unique (plan_key, cycle, slab_min)
    )`);

  await run(sql`
    create table platform.addon (
      key text primary key check (key ~ '^[a-z][a-z0-9_]{1,30}$'),
      name text not null,
      description text not null default '',
      kind text not null check (kind in ('recurring', 'one_time')),
      unit_label text not null,
      monthly_usd_minor bigint check (monthly_usd_minor is null or monthly_usd_minor >= 0),
      annual_usd_minor bigint check (annual_usd_minor is null or annual_usd_minor >= 0),
      one_time_usd_minor bigint check (one_time_usd_minor is null or one_time_usd_minor >= 0),
      grants jsonb not null default '{}',
      plans text[],
      archived_at timestamptz,
      updated_at timestamptz not null default now()
    )`);

  await run(sql`
    create table platform.country_price_override (
      country char(2) not null references platform.country_profile (country) on delete cascade,
      plan_price_id uuid not null references platform.plan_price (id) on delete cascade,
      unit_minor bigint not null check (unit_minor >= 0),
      updated_at timestamptz not null default now(),
      primary key (country, plan_price_id)
    )`);

  await run(sql`
    create table platform.fx_rate (
      id uuid primary key default gen_random_uuid(),
      rate_date date not null,
      base char(3) not null default 'USD',
      quote char(3) not null check (quote ~ '^[A-Z]{3}$'),
      rate numeric(18, 8) not null check (rate > 0),
      source text not null check (source in ('frankfurter', 'manual')),
      fetched_at timestamptz not null default now(),
      created_by uuid references platform.staff (id) on delete set null,
      unique (rate_date, base, quote, source)
    )`);

  await run(sql`
    create table platform.coupon (
      id uuid primary key default gen_random_uuid(),
      code text not null unique check (code ~ '^[A-Z0-9_-]{3,32}$'),
      name text not null,
      kind text not null check (kind in ('percent', 'flat')),
      percent_off_bp int check (percent_off_bp between 1 and 10000),
      amount_off_usd_minor bigint check (amount_off_usd_minor > 0),
      duration text not null check (duration in ('once', 'repeating', 'forever')),
      duration_cycles int check (duration_cycles > 0),
      plans text[],
      tenant_id uuid,
      campaign text,
      expires_at timestamptz,
      max_redemptions int check (max_redemptions > 0),
      redemptions int not null default 0,
      active boolean not null default true,
      created_by uuid references platform.staff (id) on delete set null,
      created_at timestamptz not null default now(),
      check ((kind = 'percent') = (percent_off_bp is not null)),
      check ((kind = 'flat') = (amount_off_usd_minor is not null)),
      check ((duration = 'repeating') = (duration_cycles is not null))
    )`);

  await run(sql`
    create table platform.billing_account (
      tenant_id uuid primary key,
      region text not null check (region in ('in', 'us')),
      country char(2) not null,
      currency char(3) not null,
      legal_name text not null,
      address_line1 text,
      address_line2 text,
      city text,
      state_code text,
      postal_code text,
      gstin text,
      billing_email text,
      billing_phone text,
      gateway text not null check (gateway in ('razorpay', 'stripe')),
      gateway_customer_ref text,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    )`);

  await run(sql`
    create table platform.payment_method (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null references platform.billing_account (tenant_id) on delete cascade,
      gateway text not null check (gateway in ('razorpay', 'stripe', 'simulated')),
      kind text not null,
      label text not null,
      mandate_ref text not null,
      customer_ref text,
      status text not null default 'active' check (status in ('active', 'revoked')),
      -- Simulated gateway only: what the next off-session charge does.
      simulated_outcome text check (simulated_outcome in ('succeed', 'decline')),
      created_at timestamptz not null default now()
    )`);

  await run(sql`
    create table platform.subscription (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null unique references platform.billing_account (tenant_id) on delete cascade,
      plan_key text not null references platform.plan (key),
      cycle text not null default 'monthly' check (cycle in ('monthly', 'annual')),
      state text not null check (state in (${sql.raw(STATES)})),
      -- Bumped on every change; regions ignore an entitlements push older than what they hold.
      version bigint not null default 1,
      trial_ends_at timestamptz,
      current_period_start timestamptz,
      current_period_end timestamptz,
      period_fx_rate_id uuid references platform.fx_rate (id),
      period_fx_rate numeric(18, 8),
      recurring_minor bigint,
      billed_students int,
      cancel_at_period_end boolean not null default false,
      pending_plan_key text references platform.plan (key),
      pending_cycle text check (pending_cycle in ('monthly', 'annual')),
      coupon_id uuid references platform.coupon (id),
      coupon_cycles_used int not null default 0,
      payment_method_id uuid references platform.payment_method (id) on delete set null,
      past_due_since timestamptz,
      next_retry_at timestamptz,
      read_only_since timestamptz,
      suspended_since timestamptz,
      over_cap_since date,
      upgrade_prompted_at timestamptz,
      state_changed_at timestamptz not null default now(),
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    )`);
  await run(sql`create index subscription_state_idx on platform.subscription (state)`);

  await run(sql`
    create table platform.subscription_addon (
      subscription_id uuid not null references platform.subscription (id) on delete cascade,
      addon_key text not null references platform.addon (key),
      quantity int not null check (quantity > 0),
      primary key (subscription_id, addon_key)
    )`);

  await run(sql`
    create table platform.complimentary_grant (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null references platform.billing_account (tenant_id) on delete cascade,
      granted_by uuid references platform.staff (id) on delete set null,
      starts_at timestamptz not null default now(),
      ends_at timestamptz check (ends_at is null or ends_at > starts_at),
      reason text not null check (length(reason) between 3 and 1000),
      revoked_at timestamptz,
      revoked_by uuid references platform.staff (id) on delete set null,
      created_at timestamptz not null default now()
    )`);
  await run(
    sql`create index complimentary_grant_tenant_idx on platform.complimentary_grant (tenant_id)`,
  );

  await run(sql`
    create table platform.quote (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null references platform.billing_account (tenant_id) on delete cascade,
      purpose text not null check (purpose in ('purchase', 'upgrade')),
      plan_key text not null references platform.plan (key),
      cycle text not null check (cycle in ('monthly', 'annual')),
      students int not null,
      currency char(3) not null,
      fx_rate_id uuid references platform.fx_rate (id),
      fx_rate numeric(18, 8) not null,
      lines jsonb not null,
      recurring_minor bigint not null,
      subtotal_minor bigint not null,
      tax_minor bigint not null,
      total_minor bigint not null,
      expires_at timestamptz not null,
      accepted_at timestamptz,
      created_at timestamptz not null default now()
    )`);

  await run(sql`
    create table platform.invoice (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null references platform.billing_account (tenant_id) on delete cascade,
      subscription_id uuid references platform.subscription (id) on delete set null,
      entity_key text not null references platform.billing_entity (key),
      number text unique check (number ~ '^[A-Za-z0-9/-]{1,16}$'),
      kind text not null check (kind in ('purchase', 'renewal', 'upgrade', 'addon')),
      status text not null default 'draft' check (status in ('draft', 'open', 'paid', 'void', 'uncollectible')),
      currency char(3) not null,
      fx_rate_id uuid references platform.fx_rate (id),
      fx_rate numeric(18, 8) not null,
      fx_rate_date date,
      fx_source text,
      period_start timestamptz,
      period_end timestamptz,
      plan_key text,
      cycle text,
      students int,
      regime text not null check (regime in ('gst_in', 'us_sales_tax', 'export_lut', 'none')),
      place_of_supply text,
      sac text,
      supplier jsonb not null,
      customer jsonb not null,
      notes text[] not null default '{}',
      subtotal_minor bigint not null,
      discount_minor bigint not null default 0,
      taxable_minor bigint not null,
      tax_minor bigint not null,
      total_minor bigint not null,
      usd_total_minor bigint not null,
      amount_paid_minor bigint not null default 0,
      amount_credited_minor bigint not null default 0,
      tax_calculation_ref text,
      quote_id uuid references platform.quote (id),
      attempt_count int not null default 0,
      issued_at timestamptz,
      due_at timestamptz,
      paid_at timestamptz,
      voided_at timestamptz,
      created_at timestamptz not null default now(),
      check (status = 'draft' or number is not null),
      check (total_minor = taxable_minor + tax_minor)
    )`);
  await run(sql`create index invoice_tenant_idx on platform.invoice (tenant_id, created_at desc)`);
  await run(sql`create index invoice_status_idx on platform.invoice (status, due_at)`);

  await run(sql`
    create table platform.invoice_line (
      invoice_id uuid not null references platform.invoice (id) on delete cascade,
      position int not null,
      kind text not null check (kind in ('plan', 'addon', 'proration', 'discount')),
      code text not null,
      description text not null,
      quantity int not null,
      unit_minor bigint not null,
      amount_minor bigint not null,
      unit_usd_minor bigint,
      primary key (invoice_id, position),
      check (amount_minor = unit_minor * quantity)
    )`);

  await run(sql`
    create table platform.invoice_tax (
      invoice_id uuid not null references platform.invoice (id) on delete cascade,
      position int not null,
      kind text not null check (kind in ('CGST', 'SGST', 'UTGST', 'IGST', 'SALES_TAX')),
      rate_bp int not null,
      amount_minor bigint not null,
      label text not null,
      primary key (invoice_id, position)
    )`);

  await run(sql`
    create table platform.credit_note (
      id uuid primary key default gen_random_uuid(),
      invoice_id uuid not null references platform.invoice (id),
      tenant_id uuid not null references platform.billing_account (tenant_id) on delete cascade,
      number text not null unique check (number ~ '^[A-Za-z0-9/-]{1,16}$'),
      reason text not null check (length(reason) between 3 and 1000),
      taxable_minor bigint not null check (taxable_minor > 0),
      tax_minor bigint not null check (tax_minor >= 0),
      total_minor bigint not null,
      tax_lines jsonb not null default '[]',
      refund boolean not null default false,
      refund_ref text,
      status text not null check (status in ('issued', 'refunded', 'refund_failed')),
      issued_by uuid references platform.staff (id) on delete set null,
      issued_at timestamptz not null default now(),
      check (total_minor = taxable_minor + tax_minor)
    )`);

  await run(sql`
    create table platform.payment (
      id uuid primary key default gen_random_uuid(),
      invoice_id uuid not null references platform.invoice (id),
      tenant_id uuid not null references platform.billing_account (tenant_id) on delete cascade,
      gateway text not null check (gateway in ('razorpay', 'stripe', 'simulated')),
      gateway_ref text,
      status text not null check (status in ('pending', 'succeeded', 'failed', 'refunded')),
      amount_minor bigint not null,
      currency char(3) not null,
      method_label text,
      failure_reason text,
      attempt int not null default 1,
      idempotency_key text not null unique,
      created_at timestamptz not null default now(),
      settled_at timestamptz,
      unique (gateway, gateway_ref)
    )`);
  await run(sql`create index payment_status_idx on platform.payment (status, created_at desc)`);

  await run(sql`
    create table platform.checkout (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null references platform.billing_account (tenant_id) on delete cascade,
      invoice_id uuid not null references platform.invoice (id),
      gateway text not null check (gateway in ('razorpay', 'stripe', 'simulated')),
      gateway_ref text,
      url text not null,
      status text not null default 'open' check (status in ('open', 'completed', 'failed', 'expired')),
      return_url text not null,
      created_at timestamptz not null default now(),
      completed_at timestamptz
    )`);

  await run(sql`
    create table platform.webhook_event (
      gateway text not null,
      event_id text not null,
      kind text not null,
      received_at timestamptz not null default now(),
      primary key (gateway, event_id)
    )`);

  await run(sql`
    create table platform.document_sequence (
      entity_key text not null references platform.billing_entity (key),
      series text not null check (series in ('invoice', 'credit_note')),
      fy text not null check (fy ~ '^[0-9]{4}$'),
      last_value int not null default 0,
      primary key (entity_key, series, fy)
    )`);

  await run(sql`
    create table platform.usage_snapshot (
      tenant_id uuid not null,
      taken_on date not null,
      active_students int not null,
      staff int not null,
      branches int not null,
      taken_at timestamptz not null default now(),
      primary key (tenant_id, taken_on)
    )`);

  await run(sql`
    create table platform.billing_event (
      id bigserial primary key,
      tenant_id uuid not null,
      subscription_id uuid,
      kind text not null,
      from_state text,
      to_state text,
      reason text,
      metadata jsonb not null default '{}',
      actor_staff_id uuid references platform.staff (id) on delete set null,
      at timestamptz not null default now()
    )`);
  await run(
    sql`create index billing_event_tenant_idx on platform.billing_event (tenant_id, at desc)`,
  );
  await run(sql`create index billing_event_kind_idx on platform.billing_event (kind, at)`);

  await run(sql`
    create table platform.billing_notification (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      kind text not null,
      ref text not null,
      channel text not null check (channel in ('email', 'sms', 'whatsapp')),
      recipient text not null,
      sent_at timestamptz not null default now(),
      unique (tenant_id, kind, ref, channel)
    )`);

  await run(sql`
    create table platform.tenant_credit (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      kind text not null check (kind in ('sms', 'whatsapp')),
      delta int not null,
      reason text not null,
      ref text,
      created_at timestamptz not null default now()
    )`);

  await run(sql`
    create table platform.billing_job (
      name text primary key,
      last_run_on date,
      last_run_at timestamptz
    )`);

  await run(sql`alter table platform.tenant_directory
    add column subscription_state text check (subscription_state in (${sql.raw(STATES)}))`);

  // ------------------------------------------------------------- seeds
  await run(sql`
    insert into platform.billing_setting (key, value) values
      ('trial_days', '21'),
      ('default_plan', '"growth"'),
      ('dunning_retry_days', '[1, 3, 7]'),
      ('trial_reminder_days', '3'),
      ('over_cap_nights', '7'),
      ('quote_valid_hours', '24')`);

  // PLACEHOLDER legal details: replace in the Admin console before the first real invoice.
  await run(sql`
    insert into platform.billing_entity
      (key, legal_name, address, country, state_code, gstin, lut_arn, sac_code, invoice_prefix, credit_note_prefix)
    values
      ('in_entity', 'EduSaaS Technologies Private Limited (placeholder)',
       'Placeholder address, Bengaluru, Karnataka 560001, India', 'IN', '29', '29AAGCE1234F1ZW',
       'AD290000000000X', '997331', 'EDS', 'ECN'),
      ('us_entity', 'EduSaaS Inc. (placeholder)',
       'Placeholder address, Wilmington, DE 19801, United States', 'US', null, null, null, '997331', 'EDSU', 'ECNU')`);

  await run(sql`
    insert into platform.country_profile
      (country, name, currency, region, gateway, billing_entity_key, tax_regime, fx_source, rounding_increment_minor, rounding_mode)
    values
      ('IN', 'India', 'INR', 'in', 'razorpay', 'in_entity', 'gst_in', 'frankfurter', 100, 'nearest'),
      ('US', 'United States', 'USD', 'us', 'stripe', 'us_entity', 'us_sales_tax', 'frankfurter', 1, 'nearest')`);

  await run(sql`
    insert into platform.plan (key, name, description, modules, features, limits, min_billed_students, sort) values
      ('solo', 'Solo', 'For an individual teacher: students, batches, attendance, fees, tests and the parent app.',
        '{core,people,attendance,fees,assessment}', '{}',
        '{"students": 100, "staff": 1, "branches": 1, "storage_gb": 5}', 10, 1),
      ('starter', 'Starter', 'For tuition academies and small institutes: adds roles, timetable, notices and reports.',
        '{core,people,attendance,fees,assessment,timetable,communication,reports}', '{custom_roles}',
        '{"students": 500, "staff": 10, "branches": 1, "storage_gb": 25}', 25, 2),
      ('growth', 'Growth', 'For schools and mid-size institutes: full assessment and results, period attendance, recordings and analytics.',
        '{core,people,attendance,fees,assessment,timetable,communication,reports,results,online_tests,live_classes}',
        '{custom_roles,period_attendance,class_recordings,analytics}',
        '{"students": 3000, "staff": null, "branches": 3, "storage_gb": 200}', 100, 3),
      ('enterprise', 'Enterprise', 'For school groups and colleges: everything, with multi-branch, custom domain, SSO, API access and dedicated support.',
        '{core,people,attendance,fees,assessment,timetable,communication,reports,results,online_tests,live_classes,admissions,finance,lms,operations,hr,payroll,transport,hostel,library,inventory}',
        '{custom_roles,period_attendance,class_recordings,analytics,multi_branch,custom_domain,sso,api_access,white_label,dedicated_support}',
        '{"students": null, "staff": null, "branches": null, "storage_gb": null}', 500, 4)`);

  // The draft's slabs, prices to be entered by the Super Admin ("TBD" in the draft).
  await run(sql`
    insert into platform.plan_price (plan_key, cycle, slab_min, slab_max)
    select p.key, c.cycle, s.min, s.max
    from platform.plan p
    cross join (values ('monthly'), ('annual')) as c (cycle)
    cross join (values (0, 100), (101, 500), (501, 2000), (2001, 5000), (5001, null)) as s (min, max)`);

  await run(sql`
    insert into platform.addon (key, name, description, kind, unit_label, grants, plans) values
      ('sms_credits', 'SMS credit pack', '1,000 SMS messages', 'one_time', 'pack of 1,000', '{"credits": {"sms": 1000}}', null),
      ('whatsapp_credits', 'WhatsApp credit pack', '1,000 WhatsApp messages', 'one_time', 'pack of 1,000', '{"credits": {"whatsapp": 1000}}', null),
      ('extra_storage', 'Extra storage', '50 GB more storage', 'recurring', '50 GB', '{"limits": {"storage_gb": 50}}', null),
      ('video_retention', 'Extended video retention', 'Keep class recordings 90 days longer', 'recurring', 'extra 90 days', '{"features": ["extended_video_retention"]}', null),
      ('extra_branch', 'Extra branch', 'One more branch or campus', 'recurring', 'branch', '{"limits": {"branches": 1}}', null),
      ('white_label_app', 'White-label app', 'Your own branded app (v2)', 'recurring', 'app', '{"features": ["white_label"]}', '{enterprise}')`);

  // ------------------------------------------------------------- grants
  for (const t of TABLES) {
    await run(
      sql`grant select, insert, update, delete on ${sql.raw(`platform.${t}`)} to edusaas_control`,
    );
  }
  await run(sql`grant usage, select on sequence platform.billing_event_id_seq to edusaas_control`);
  await run(
    sql`grant update (subscription_state, plan_key, updated_at) on platform.tenant_directory to edusaas_control`,
  );
  // The auth edge shows a restricted organisation in the switcher.
  await run(sql`grant select (subscription_state) on platform.tenant_directory to edusaas_edge`);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  const run = (q: ReturnType<typeof sql>) => q.execute(db);
  await run(sql`revoke select (subscription_state) on platform.tenant_directory from edusaas_edge`);
  await run(
    sql`revoke update (subscription_state) on platform.tenant_directory from edusaas_control`,
  );
  await run(sql`alter table platform.tenant_directory drop column subscription_state`);
  for (const t of [...TABLES].reverse()) {
    await run(sql`drop table ${sql.raw(`platform.${t}`)}`);
  }
}

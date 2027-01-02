import { sql, type Kysely } from 'kysely';

/**
 * Phase 14 in each region (ADR 0016): the canteen.
 *   - settings, items (price, food type, what they contain, tax, optional stock item)
 *   - menus per branch, date and slot, with the items on them and a pre-order cut-off
 *   - wallets for students and staff: the balance moves only by append-only entries,
 *     and an online debit can never take it below zero (the entry trigger refuses)
 *   - top-ups (office or the organisation's own gateway), sales with lines, pre-orders,
 *     refunds and the nightly balance check
 *   - allergies and diets on the student record, for the counter's check
 *   - fee checkouts gain a purpose, so a wallet top-up rides the fee gateway flow
 *   - three notification kinds, the canteen staff role and the canteen permissions
 *     for existing tenants, and the canteen module for Enterprise tenants
 * The first migration after the launch baseline: it only expands (migrations-lint).
 * Migration SQL stays ASCII-only (the test cluster's encoding is WIN1252).
 */
// migrations-lint: allow index-not-concurrent (every index is on a table created here)

const KINDS_BEFORE = [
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
  'recording_expiring',
  'recording_failed',
  'leave_requested',
  'leave_decided',
  'payslip_ready',
  'cover_needed',
  'bus_approaching',
  'bus_boarding',
  'hostel_absent',
];
const KINDS_AFTER = [...KINDS_BEFORE, 'canteen_low_balance', 'canteen_purchase', 'canteen_topup'];
const list = (xs: readonly string[]) => sql.raw(xs.map((x) => `'${x}'`).join(', '));

/** Kept in step with packages/domain/src/canteen.ts. */
const CONTAINS = [
  'peanut',
  'tree_nut',
  'milk',
  'egg',
  'gluten',
  'soy',
  'fish',
  'shellfish',
  'sesame',
  'mustard',
  'meat',
  'beef',
  'pork',
  'onion_garlic',
  'root_vegetables',
  'alcohol',
];
const ALLERGIES = [
  'peanut',
  'tree_nut',
  'milk',
  'egg',
  'gluten',
  'soy',
  'fish',
  'shellfish',
  'sesame',
  'mustard',
];
const DIETS = ['veg', 'vegan', 'jain', 'halal', 'no_beef', 'no_pork', 'egg_free'];
const SLOTS = ['breakfast', 'morning_break', 'lunch', 'evening', 'dinner'];

/** The role template as packages/permissions/src/roles.ts defines it on 2027-01-02. */
const CANTEEN_STAFF = {
  key: 'canteen_staff',
  name: 'Canteen staff',
  description: 'Sells at the canteen counter and hands out pre-orders.',
  defaultScope: 'branch',
  allowedScopes: ['branch', 'tenant'],
  permissions: ['canteen.sell', 'canteen.view', 'org.structure.view'],
};
const CANTEEN_ORG_TYPES = ['school', 'college', 'coaching', 'tuition'];

/** Canteen permissions given to the existing default roles (roles.ts). */
const GRANTS: Record<string, string[]> = {
  org_owner: [
    'canteen.view',
    'canteen.order',
    'canteen.pay',
    'canteen.sell',
    'canteen.manage',
    'canteen.collect',
    'canteen.refund',
    'canteen.reports',
  ],
  director: ['canteen.view', 'canteen.reports'],
  manager: ['canteen.view', 'canteen.manage', 'canteen.reports'],
  accountant: ['canteen.view', 'canteen.collect', 'canteen.refund', 'canteen.reports'],
  parent: ['canteen.view', 'canteen.order', 'canteen.pay'],
  student: ['canteen.view', 'canteen.order'],
  staff_self_service: ['canteen.view', 'canteen.order', 'canteen.pay'],
};
const LIFTED = ['tenant', 'role', 'role_permission', 'role_assignment'];

const TABLES = [
  'canteen_setting',
  'canteen_item',
  'canteen_menu',
  'canteen_menu_item',
  'canteen_wallet',
  'canteen_topup',
  'canteen_sale',
  'canteen_sale_line',
  'canteen_preorder',
  'canteen_refund',
  'canteen_wallet_entry',
  'canteen_balance_check',
];

export async function up(db: Kysely<unknown>): Promise<void> {
  const run = (q: ReturnType<typeof sql>) => q.execute(db);

  // ---------------------------------------------------------------- settings and items
  await run(sql`
    create table app.canteen_setting (
      tenant_id uuid primary key references app.tenant (tenant_id) on delete cascade,
      payment_mode text not null default 'prepaid' check (payment_mode in ('prepaid', 'postpaid')),
      offline_allowance_minor bigint not null check (offline_allowance_minor >= 0),
      low_balance_minor bigint not null default 0 check (low_balance_minor >= 0),
      uncollected text not null default 'charge' check (uncollected in ('charge', 'refund')),
      purchase_alerts boolean not null default false,
      updated_at timestamptz not null default now()
    )`);

  await run(sql`
    create table app.canteen_item (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      branch_id uuid not null,
      name text not null check (length(name) between 1 and 120),
      category text not null check (length(category) between 1 and 60),
      price_minor bigint not null check (price_minor >= 0),
      food_type text not null check (food_type in ('veg', 'egg', 'non_veg', 'not_food')),
      contains text[] not null default '{}' check (contains <@ array[${list(CONTAINS)}]::text[]),
      tax_rate_bp int not null default 0 check (tax_rate_bp between 0 and 10000),
      inventory_item_id uuid,
      available boolean not null default true,
      archived_at timestamptz,
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, branch_id, name),
      foreign key (tenant_id, branch_id) references app.branch (tenant_id, id),
      foreign key (tenant_id, inventory_item_id) references app.inventory_item (tenant_id, id)
    )`);

  await run(sql`
    create table app.canteen_menu (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      branch_id uuid not null,
      menu_date date not null,
      slot text not null check (slot in (${list(SLOTS)})),
      preorder_cutoff_at timestamptz,
      closed_at timestamptz,
      note text check (length(note) <= 300),
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, branch_id, menu_date, slot),
      foreign key (tenant_id, branch_id) references app.branch (tenant_id, id)
    )`);

  await run(sql`
    create table app.canteen_menu_item (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      menu_id uuid not null,
      item_id uuid not null,
      max_preorders int check (max_preorders > 0),
      unique (tenant_id, id),
      unique (tenant_id, menu_id, item_id),
      foreign key (tenant_id, menu_id) references app.canteen_menu (tenant_id, id) on delete cascade,
      foreign key (tenant_id, item_id) references app.canteen_item (tenant_id, id)
    )`);

  // ---------------------------------------------------------------- wallets and money
  await run(sql`
    create table app.canteen_wallet (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      branch_id uuid not null,
      student_id uuid,
      staff_id uuid,
      currency text not null check (currency ~ '^[A-Z]{3}$'),
      balance_minor bigint not null default 0,
      daily_limit_minor bigint check (daily_limit_minor >= 0),
      blocked_categories text[] not null default '{}',
      blocked_item_ids uuid[] not null default '{}',
      card_uid text check (length(card_uid) between 4 and 64),
      low_alerted_on date,
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, student_id),
      unique (tenant_id, staff_id),
      unique (tenant_id, card_uid),
      check (num_nonnulls(student_id, staff_id) = 1),
      foreign key (tenant_id, branch_id) references app.branch (tenant_id, id),
      foreign key (tenant_id, student_id) references app.student (tenant_id, id) on delete cascade,
      foreign key (tenant_id, staff_id) references app.staff (tenant_id, id) on delete cascade
    )`);

  await run(sql`
    create table app.canteen_topup (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      wallet_id uuid not null,
      branch_id uuid not null,
      amount_minor bigint not null check (amount_minor > 0),
      currency text not null check (currency ~ '^[A-Z]{3}$'),
      method text not null check (method in ('cash', 'upi', 'card', 'bank_transfer', 'online')),
      source text not null check (source in ('manual', 'webhook', 'reconciliation')),
      gateway_account_id uuid,
      gateway_ref text,
      checkout_id uuid,
      receipt_no text not null,
      reference text check (length(reference) <= 120),
      idempotency_key text not null check (length(idempotency_key) between 8 and 200),
      received_by_user_id uuid,
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, idempotency_key),
      check ((source = 'manual') = (gateway_ref is null)),
      foreign key (tenant_id, wallet_id) references app.canteen_wallet (tenant_id, id) on delete cascade,
      foreign key (tenant_id, branch_id) references app.branch (tenant_id, id),
      foreign key (tenant_id, gateway_account_id) references app.gateway_account (tenant_id, id)
    )`);
  await run(sql`create unique index canteen_topup_gateway_idx
    on app.canteen_topup (tenant_id, gateway_account_id, gateway_ref) where gateway_ref is not null`);

  await run(sql`
    create table app.canteen_sale (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      branch_id uuid not null,
      counter text not null default 'Counter' check (length(counter) between 1 and 40),
      student_id uuid,
      staff_id uuid,
      wallet_id uuid,
      pay_method text not null check (pay_method in ('wallet', 'fee_account', 'cash')),
      status text not null default 'completed' check (status in ('completed', 'unpaid', 'voided')),
      total_minor bigint not null check (total_minor >= 0),
      tax_minor bigint not null default 0 check (tax_minor >= 0),
      currency text not null check (currency ~ '^[A-Z]{3}$'),
      sale_date date not null,
      sold_at timestamptz not null,
      recorded_at timestamptz not null default now(),
      offline boolean not null default false,
      idempotency_key text not null check (length(idempotency_key) between 8 and 200),
      override_reason text check (length(override_reason) between 3 and 300),
      overridden text[] not null default '{}',
      fee_invoice_id uuid,
      voided_at timestamptz,
      void_reason text check (length(void_reason) <= 300),
      settled_at timestamptz,
      by_user_id uuid not null,
      unique (tenant_id, id),
      unique (tenant_id, idempotency_key),
      check (num_nonnulls(student_id, staff_id) <= 1),
      check (pay_method <> 'wallet' or wallet_id is not null),
      check (pay_method <> 'fee_account' or student_id is not null),
      check ((status = 'voided') = (voided_at is not null)),
      check ((cardinality(overridden) = 0) = (override_reason is null)),
      foreign key (tenant_id, branch_id) references app.branch (tenant_id, id),
      foreign key (tenant_id, student_id) references app.student (tenant_id, id) on delete cascade,
      foreign key (tenant_id, staff_id) references app.staff (tenant_id, id) on delete cascade,
      foreign key (tenant_id, wallet_id) references app.canteen_wallet (tenant_id, id) on delete cascade,
      foreign key (tenant_id, fee_invoice_id) references app.fee_invoice (tenant_id, id)
    )`);
  await run(
    sql`create index canteen_sale_day_idx on app.canteen_sale (tenant_id, branch_id, sale_date)`,
  );
  await run(sql`create index canteen_sale_student_idx on app.canteen_sale (tenant_id, student_id, sale_date)
    where student_id is not null`);
  await run(sql`create index canteen_sale_staff_idx on app.canteen_sale (tenant_id, staff_id, sale_date)
    where staff_id is not null`);
  await run(sql`create index canteen_sale_unbilled_idx on app.canteen_sale (tenant_id, sale_date)
    where pay_method = 'fee_account' and fee_invoice_id is null and status = 'completed'`);

  await run(sql`
    create table app.canteen_sale_line (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      sale_id uuid not null,
      item_id uuid not null,
      name text not null check (length(name) between 1 and 120),
      quantity int not null check (quantity between 1 and 100),
      unit_price_minor bigint not null check (unit_price_minor >= 0),
      tax_rate_bp int not null default 0 check (tax_rate_bp between 0 and 10000),
      amount_minor bigint not null check (amount_minor >= 0),
      tax_minor bigint not null default 0 check (tax_minor >= 0),
      unique (tenant_id, id),
      foreign key (tenant_id, sale_id) references app.canteen_sale (tenant_id, id) on delete cascade,
      foreign key (tenant_id, item_id) references app.canteen_item (tenant_id, id)
    )`);
  await run(
    sql`create index canteen_sale_line_sale_idx on app.canteen_sale_line (tenant_id, sale_id)`,
  );

  await run(sql`
    create table app.canteen_preorder (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      menu_id uuid not null,
      sale_id uuid not null,
      student_id uuid,
      staff_id uuid,
      status text not null default 'placed'
        check (status in ('placed', 'collected', 'cancelled', 'uncollected')),
      placed_by_user_id uuid not null,
      placed_at timestamptz not null default now(),
      collected_at timestamptz,
      closed_at timestamptz,
      unique (tenant_id, id),
      unique (tenant_id, sale_id),
      check (num_nonnulls(student_id, staff_id) = 1),
      check ((status = 'collected') = (collected_at is not null)),
      foreign key (tenant_id, menu_id) references app.canteen_menu (tenant_id, id) on delete cascade,
      foreign key (tenant_id, sale_id) references app.canteen_sale (tenant_id, id) on delete cascade,
      foreign key (tenant_id, student_id) references app.student (tenant_id, id) on delete cascade,
      foreign key (tenant_id, staff_id) references app.staff (tenant_id, id) on delete cascade
    )`);
  await run(
    sql`create index canteen_preorder_menu_idx on app.canteen_preorder (tenant_id, menu_id)`,
  );

  await run(sql`
    create table app.canteen_refund (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      wallet_id uuid not null,
      amount_minor bigint not null check (amount_minor > 0),
      currency text not null check (currency ~ '^[A-Z]{3}$'),
      method text not null check (method in ('cash', 'bank_transfer')),
      reference text check (length(reference) <= 120),
      reason text not null check (length(reason) between 3 and 300),
      by_user_id uuid not null,
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      foreign key (tenant_id, wallet_id) references app.canteen_wallet (tenant_id, id) on delete cascade
    )`);

  await run(sql`
    create table app.canteen_wallet_entry (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      wallet_id uuid not null,
      kind text not null check (kind in ('topup', 'sale', 'sale_reversal', 'refund', 'settle')),
      amount_minor bigint not null check (amount_minor <> 0),
      offline boolean not null default false,
      sale_id uuid,
      topup_id uuid,
      refund_id uuid,
      by_user_id uuid,
      at timestamptz not null default now(),
      unique (tenant_id, id),
      check ((kind in ('sale', 'sale_reversal', 'settle')) = (sale_id is not null)),
      check ((kind = 'topup') = (topup_id is not null)),
      check ((kind = 'refund') = (refund_id is not null)),
      check ((kind in ('topup', 'sale_reversal')) = (amount_minor > 0)),
      check (not offline or kind = 'sale'),
      foreign key (tenant_id, wallet_id) references app.canteen_wallet (tenant_id, id) on delete cascade,
      foreign key (tenant_id, sale_id) references app.canteen_sale (tenant_id, id) on delete cascade,
      foreign key (tenant_id, topup_id) references app.canteen_topup (tenant_id, id) on delete cascade,
      foreign key (tenant_id, refund_id) references app.canteen_refund (tenant_id, id) on delete cascade
    )`);
  await run(
    sql`create index canteen_wallet_entry_wallet_idx on app.canteen_wallet_entry (tenant_id, wallet_id, at desc)`,
  );

  // The balance moves only by entries. An online debit that would take it below zero is
  // refused here, under the wallet's row lock, so racing counters queue and cannot
  // overdraw (D15). Offline sales were already handed over: the API caps them first.
  await run(sql`
    create function app.canteen_apply_entry() returns trigger language plpgsql as $$
    declare
      after_balance bigint;
    begin
      if tg_op <> 'INSERT' then
        raise exception 'canteen wallet entries cannot be changed; record a new entry'
          using errcode = 'P0001';
      end if;
      update app.canteen_wallet set balance_minor = balance_minor + new.amount_minor
        where tenant_id = new.tenant_id and id = new.wallet_id
        returning balance_minor into after_balance;
      if new.amount_minor < 0 and not new.offline and after_balance < 0 then
        raise exception 'canteen wallet balance too low'
          using errcode = '23514', constraint = 'canteen_wallet_balance';
      end if;
      return new;
    end $$`);
  await run(sql`create trigger canteen_wallet_entry_apply after insert on app.canteen_wallet_entry
    for each row execute function app.canteen_apply_entry()`);
  await run(sql`create trigger canteen_wallet_entry_guard before update on app.canteen_wallet_entry
    for each row execute function app.canteen_apply_entry()`);
  // Append-only for the application: rows go only with their wallet (cascade, as owner).
  await run(sql`revoke update, delete, truncate on app.canteen_wallet_entry from edusaas_app`);

  await run(sql`
    create table app.canteen_balance_check (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      checked_on date not null,
      currency text not null check (currency ~ '^[A-Z]{3}$'),
      wallets_minor bigint not null,
      entries_minor bigint not null,
      ledger_minor bigint not null,
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, checked_on, currency)
    )`);

  for (const t of TABLES) {
    await run(sql`select app.enable_tenant_rls(${sql.lit(`app.${t}`)}::regclass)`);
  }

  // The canteen clock: organisations with menus to close or wallets to check.
  await run(sql`
    create function app.canteen_tick_tenants(p_before date)
    returns table (tenant_id uuid)
    language sql stable security definer set search_path = pg_catalog, app as $$
      select tenant_id from app.canteen_menu where closed_at is null and menu_date < p_before
      union
      select tenant_id from app.canteen_wallet
    $$`);
  for (const t of ['canteen_menu', 'canteen_wallet']) {
    await run(
      sql`create policy definer_lookup on ${sql.raw(`app.${t}`)} for select to current_user using (true)`,
    );
  }
  await run(sql`revoke execute on function app.canteen_tick_tenants(date) from public`);
  await run(sql`grant execute on function app.canteen_tick_tenants(date) to edusaas_app`);

  // ---------------------------------------------------------------- existing tables
  // Fee checkouts carry a purpose: a wallet top-up rides the same gateway, webhook and
  // nightly reconciliation as fees (ADR 0016 section 4).
  await run(sql`alter table app.fee_checkout
    add column purpose text not null default 'fees' check (purpose in ('fees', 'canteen_topup'))`);
  await run(sql`alter table app.fee_checkout add column canteen_wallet_id uuid`);
  await run(sql`alter table app.fee_checkout add column canteen_topup_id uuid`);
  await run(sql`alter table app.fee_checkout add constraint fee_checkout_canteen_wallet_fk
    foreign key (tenant_id, canteen_wallet_id) references app.canteen_wallet (tenant_id, id)
    on delete cascade not valid`);
  await run(sql`alter table app.fee_checkout validate constraint fee_checkout_canteen_wallet_fk`);
  await run(sql`alter table app.fee_checkout add constraint fee_checkout_canteen_purpose_check
    check ((purpose = 'canteen_topup') = (canteen_wallet_id is not null)) not valid`);
  await run(
    sql`alter table app.fee_checkout validate constraint fee_checkout_canteen_purpose_check`,
  );
  // A staff member's wallet has no student: only fee checkouts must name one.
  await run(sql`alter table app.fee_checkout alter column student_id drop not null`);
  await run(sql`alter table app.fee_checkout add constraint fee_checkout_student_check
    check (purpose <> 'fees' or student_id is not null) not valid`);
  await run(sql`alter table app.fee_checkout validate constraint fee_checkout_student_check`);

  await run(sql`alter table app.student
    add column allergies text[] not null default '{}' check (allergies <@ array[${list(ALLERGIES)}]::text[])`);
  await run(sql`alter table app.student
    add column diets text[] not null default '{}' check (diets <@ array[${list(DIETS)}]::text[])`);

  await run(sql`alter table app.notification drop constraint notification_kind_check`);
  await run(sql`alter table app.notification add constraint notification_kind_check
    check (kind in (${list(KINDS_AFTER)})) not valid`);
  await run(sql`alter table app.notification validate constraint notification_kind_check`);

  // ---------------------------------------------------------------- roles, permissions, module
  // Forced RLS hides rows from the owner, so lift it while seeding existing tenants.
  for (const t of LIFTED)
    await run(sql`alter table ${sql.raw(`app.${t}`)} no force row level security`);
  const r = CANTEEN_STAFF;
  await run(sql`
    insert into app.role (tenant_id, template_key, name, description, default_scope, allowed_scopes)
    select t.tenant_id, ${r.key}, ${r.name}, ${r.description}, ${r.defaultScope},
           ${sql.raw(`array[${r.allowedScopes.map((s) => `'${s}'`).join(', ')}]::text[]`)}
      from app.tenant t
     where t.org_type in (${list(CANTEEN_ORG_TYPES)})
    on conflict do nothing`);
  for (const [template, keys] of Object.entries({ ...GRANTS, [r.key]: r.permissions })) {
    await run(sql`
      insert into app.role_permission (tenant_id, role_id, permission_key)
      select r.tenant_id, r.id, p.key
        from app.role r
        cross join unnest(${sql.raw(`array[${keys.map((k) => `'${k}'`).join(', ')}]::text[]`)}) as p(key)
       where r.template_key = ${template}
      on conflict do nothing`);
  }
  // Enterprise has every module (ADR 0005); null enabled_modules already means all.
  await run(sql`
    update app.tenant set enabled_modules = array_append(enabled_modules, 'canteen')
     where plan_key = 'enterprise' and enabled_modules is not null
       and not ('canteen' = any (enabled_modules))`);
  for (const t of LIFTED)
    await run(sql`alter table ${sql.raw(`app.${t}`)} force row level security`);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  const run = (q: ReturnType<typeof sql>) => q.execute(db);
  for (const t of LIFTED)
    await run(sql`alter table ${sql.raw(`app.${t}`)} no force row level security`);
  await run(sql`update app.tenant set enabled_modules = array_remove(enabled_modules, 'canteen')
    where enabled_modules is not null`);
  await run(sql`delete from app.role_assignment
    where role_id in (select id from app.role where template_key = ${CANTEEN_STAFF.key})`);
  await run(sql`delete from app.role where template_key = ${CANTEEN_STAFF.key}`);
  await run(sql`delete from app.role_permission where permission_key like 'canteen.%'`);
  for (const t of LIFTED)
    await run(sql`alter table ${sql.raw(`app.${t}`)} force row level security`);

  await run(sql`delete from app.notification where kind not in (${list(KINDS_BEFORE)})`);
  await run(sql`alter table app.notification drop constraint notification_kind_check`);
  await run(sql`alter table app.notification add constraint notification_kind_check
    check (kind in (${list(KINDS_BEFORE)}))`);
  await run(sql`alter table app.student drop column diets`);
  await run(sql`alter table app.student drop column allergies`);
  await run(sql`delete from app.fee_checkout where purpose <> 'fees'`);
  await run(sql`alter table app.fee_checkout drop constraint fee_checkout_student_check`);
  await run(sql`alter table app.fee_checkout alter column student_id set not null`);
  await run(sql`alter table app.fee_checkout drop constraint fee_checkout_canteen_purpose_check`);
  await run(sql`alter table app.fee_checkout drop constraint fee_checkout_canteen_wallet_fk`);
  await run(sql`alter table app.fee_checkout drop column canteen_topup_id`);
  await run(sql`alter table app.fee_checkout drop column canteen_wallet_id`);
  await run(sql`alter table app.fee_checkout drop column purpose`);

  for (const t of ['canteen_menu', 'canteen_wallet']) {
    await run(sql`drop policy definer_lookup on ${sql.raw(`app.${t}`)}`);
  }
  await run(sql`drop function app.canteen_tick_tenants(date)`);
  await run(sql`drop trigger canteen_wallet_entry_guard on app.canteen_wallet_entry`);
  await run(sql`drop trigger canteen_wallet_entry_apply on app.canteen_wallet_entry`);
  for (const t of [...TABLES].reverse()) {
    await run(sql`drop table ${sql.raw(`app.${t}`)}`);
  }
  await run(sql`drop function app.canteen_apply_entry()`);
}

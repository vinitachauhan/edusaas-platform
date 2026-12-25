import { sql, type Kysely } from 'kysely';

/**
 * Phase 8 in each region (ADR 0010):
 *   - fee settings, heads, structures with instalments, lines and a late-fine rule
 *   - concession types and per-student concessions (with approval)
 *   - invoices with lines, payments with allocations, refunds, gapless receipt counters
 *   - gateway accounts (own or platform), checkouts, raw webhook events, the simulated
 *     gateway's own records, nightly reconciliation runs and items
 *   - the double-entry ledger (accounts, entries, postings) with a balance check on
 *     commit, append-only for the application role
 *   - the platform balance (never negative), deposits, expenses and payouts
 *   - notification kinds for fee reminders and receipts
 * Every table is tenant-scoped with forced RLS and composite (tenant_id, id) keys.
 * Migration SQL stays ASCII-only (the test cluster's encoding is WIN1252).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  const run = (q: ReturnType<typeof sql>) => q.execute(db);

  // ---------------------------------------------------------------- setup
  await run(sql`
    create table app.fee_setting (
      tenant_id uuid primary key references app.tenant (tenant_id) on delete cascade,
      receipt_prefix text not null default 'RCT' check (receipt_prefix ~ '^[A-Za-z0-9_-]{1,12}$'),
      fy_start_month int not null default 4 check (fy_start_month between 1 and 12),
      reminders_enabled boolean not null default true,
      reminder_offsets int[] not null default '{-3,0,7}',
      reminder_channels text[] not null default '{in_app,sms}',
      updated_at timestamptz not null default now()
    )`);

  await run(sql`
    create table app.fee_head (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null references app.tenant (tenant_id) on delete cascade,
      name text not null check (length(name) between 1 and 60),
      archived_at timestamptz,
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, name)
    )`);

  await run(sql`
    create table app.fee_structure (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      branch_id uuid not null,
      academic_year_id uuid not null,
      group_id uuid not null,
      name text not null check (length(name) between 1 and 120),
      status text not null default 'draft' check (status in ('draft', 'published')),
      fine_kind text check (fine_kind in ('flat', 'per_day')),
      fine_amount_minor bigint check (fine_amount_minor > 0),
      fine_grace_days int not null default 0 check (fine_grace_days between 0 and 365),
      fine_cap_minor bigint check (fine_cap_minor > 0),
      applied_at timestamptz,
      created_by_user_id uuid,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, academic_year_id, group_id, name),
      check ((fine_kind is null) = (fine_amount_minor is null)),
      foreign key (tenant_id, branch_id) references app.branch (tenant_id, id),
      foreign key (tenant_id, academic_year_id) references app.academic_year (tenant_id, id),
      foreign key (tenant_id, group_id) references app.academic_group (tenant_id, id)
    )`);

  await run(sql`
    create table app.fee_instalment (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      structure_id uuid not null,
      name text not null check (length(name) between 1 and 60),
      due_on date not null,
      position int not null default 0,
      unique (tenant_id, id),
      unique (tenant_id, structure_id, name),
      foreign key (tenant_id, structure_id) references app.fee_structure (tenant_id, id) on delete cascade
    )`);

  await run(sql`
    create table app.fee_structure_line (
      tenant_id uuid not null,
      structure_id uuid not null,
      instalment_id uuid not null,
      head_id uuid not null,
      amount_minor bigint not null check (amount_minor > 0),
      primary key (tenant_id, instalment_id, head_id),
      foreign key (tenant_id, structure_id) references app.fee_structure (tenant_id, id) on delete cascade,
      foreign key (tenant_id, instalment_id) references app.fee_instalment (tenant_id, id) on delete cascade,
      foreign key (tenant_id, head_id) references app.fee_head (tenant_id, id)
    )`);

  // ---------------------------------------------------------------- concessions
  await run(sql`
    create table app.concession_type (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null references app.tenant (tenant_id) on delete cascade,
      name text not null check (length(name) between 1 and 80),
      kind text not null check (kind in ('percent', 'fixed')),
      value numeric(14, 2) not null check (value > 0),
      head_ids uuid[] not null default '{}',
      is_scholarship boolean not null default false,
      archived_at timestamptz,
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, name),
      check (kind <> 'percent' or value <= 100)
    )`);

  await run(sql`
    create table app.student_concession (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      student_id uuid not null,
      academic_year_id uuid not null,
      type_id uuid not null,
      status text not null default 'pending'
        check (status in ('pending', 'approved', 'rejected', 'revoked')),
      reason text check (length(reason) <= 500),
      requested_by_user_id uuid,
      decided_by_user_id uuid,
      decided_at timestamptz,
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      foreign key (tenant_id, student_id) references app.student (tenant_id, id) on delete cascade,
      foreign key (tenant_id, academic_year_id) references app.academic_year (tenant_id, id),
      foreign key (tenant_id, type_id) references app.concession_type (tenant_id, id)
    )`);
  await run(sql`
    create unique index student_concession_live_idx on app.student_concession
      (tenant_id, student_id, academic_year_id, type_id) where status in ('pending', 'approved')`);

  // ---------------------------------------------------------------- invoices and payments
  await run(sql`
    create table app.fee_invoice (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      branch_id uuid not null,
      student_id uuid not null,
      academic_year_id uuid,
      structure_id uuid,
      instalment_id uuid,
      title text not null check (length(title) between 1 and 200),
      due_on date not null,
      currency text not null check (currency ~ '^[A-Z]{3}$'),
      gross_minor bigint not null check (gross_minor >= 0),
      concession_minor bigint not null default 0 check (concession_minor >= 0),
      fine_minor bigint not null default 0 check (fine_minor >= 0),
      fine_waived_minor bigint not null default 0 check (fine_waived_minor >= 0),
      paid_principal_minor bigint not null default 0 check (paid_principal_minor >= 0),
      paid_fine_minor bigint not null default 0 check (paid_fine_minor >= 0),
      status text not null default 'open' check (status in ('open', 'partly_paid', 'paid', 'cancelled')),
      cancelled_at timestamptz,
      cancel_reason text check (length(cancel_reason) <= 500),
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      unique (tenant_id, id),
      check (concession_minor <= gross_minor),
      check (paid_principal_minor <= gross_minor - concession_minor),
      check (fine_waived_minor + paid_fine_minor <= fine_minor),
      foreign key (tenant_id, branch_id) references app.branch (tenant_id, id),
      foreign key (tenant_id, student_id) references app.student (tenant_id, id) on delete cascade,
      foreign key (tenant_id, structure_id) references app.fee_structure (tenant_id, id),
      foreign key (tenant_id, instalment_id) references app.fee_instalment (tenant_id, id)
    )`);
  await run(sql`
    create unique index fee_invoice_instalment_idx on app.fee_invoice (tenant_id, student_id, instalment_id)
      where instalment_id is not null`);
  await run(sql`create index fee_invoice_due_idx on app.fee_invoice (tenant_id, status, due_on)`);
  await run(sql`create index fee_invoice_student_idx on app.fee_invoice (tenant_id, student_id)`);

  await run(sql`
    create table app.fee_invoice_line (
      tenant_id uuid not null,
      invoice_id uuid not null,
      head_id uuid not null,
      gross_minor bigint not null check (gross_minor >= 0),
      concession_minor bigint not null default 0 check (concession_minor >= 0),
      concession_parts jsonb not null default '[]',
      primary key (tenant_id, invoice_id, head_id),
      check (concession_minor <= gross_minor),
      foreign key (tenant_id, invoice_id) references app.fee_invoice (tenant_id, id) on delete cascade,
      foreign key (tenant_id, head_id) references app.fee_head (tenant_id, id)
    )`);

  await run(sql`
    create table app.receipt_counter (
      tenant_id uuid not null references app.tenant (tenant_id) on delete cascade,
      fy text not null,
      last_no int not null default 0,
      primary key (tenant_id, fy)
    )`);

  await run(sql`
    create table app.gateway_account (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null references app.tenant (tenant_id) on delete cascade,
      branch_id uuid,
      provider text not null check (provider in ('razorpay', 'stripe', 'simulated')),
      mode text not null check (mode in ('own', 'platform')),
      label text not null check (length(label) between 1 and 80),
      key_id text check (length(key_id) <= 200),
      secret_enc text,
      webhook_secret_enc text,
      connected_account_id text check (length(connected_account_id) <= 200),
      status text not null default 'active' check (status in ('active', 'disabled')),
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      foreign key (tenant_id, branch_id) references app.branch (tenant_id, id),
      check (mode = 'platform' or webhook_secret_enc is not null),
      check (mode = 'own' or connected_account_id is not null)
    )`);

  await run(sql`
    create table app.fee_checkout (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      student_id uuid not null,
      account_id uuid not null,
      invoice_ids uuid[] not null,
      amount_minor bigint not null check (amount_minor > 0),
      currency text not null,
      status text not null default 'created' check (status in ('created', 'paid', 'failed', 'expired')),
      gateway_ref text,
      url text,
      payment_id uuid,
      created_by_user_id uuid,
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      foreign key (tenant_id, student_id) references app.student (tenant_id, id) on delete cascade,
      foreign key (tenant_id, account_id) references app.gateway_account (tenant_id, id)
    )`);

  await run(sql`
    create table app.fee_payment (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      branch_id uuid not null,
      student_id uuid not null,
      amount_minor bigint not null check (amount_minor > 0),
      currency text not null check (currency ~ '^[A-Z]{3}$'),
      mode text not null check (mode in ('bypass', 'platform')),
      method text not null check (method in ('cash', 'cheque', 'bank_transfer', 'upi', 'card', 'online')),
      source text not null check (source in ('manual', 'webhook', 'reconciliation')),
      gateway_account_id uuid,
      gateway_ref text,
      checkout_id uuid,
      paid_on date not null,
      reference text check (length(reference) <= 120),
      note text check (length(note) <= 500),
      receipt_no text not null,
      advance_minor bigint not null default 0 check (advance_minor >= 0),
      advance_used_minor bigint not null default 0 check (advance_used_minor >= 0),
      refunded_minor bigint not null default 0 check (refunded_minor >= 0),
      status text not null default 'succeeded' check (status in ('succeeded', 'bounced')),
      bounced_at timestamptz,
      idempotency_key text not null check (length(idempotency_key) between 8 and 200),
      received_by_user_id uuid,
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, receipt_no),
      unique (tenant_id, idempotency_key),
      unique (tenant_id, gateway_account_id, gateway_ref),
      check (refunded_minor <= amount_minor),
      check (advance_used_minor <= advance_minor),
      check ((gateway_account_id is null) = (method in ('cash', 'cheque', 'bank_transfer', 'upi', 'card') and source = 'manual')),
      foreign key (tenant_id, branch_id) references app.branch (tenant_id, id),
      foreign key (tenant_id, student_id) references app.student (tenant_id, id),
      foreign key (tenant_id, gateway_account_id) references app.gateway_account (tenant_id, id)
    )`);
  await run(sql`create index fee_payment_day_idx on app.fee_payment (tenant_id, paid_on)`);
  await run(sql`create index fee_payment_student_idx on app.fee_payment (tenant_id, student_id)`);

  // Signed amounts: a refund or bounce writes negative rows; kind says which.
  await run(sql`
    create table app.fee_allocation (
      id bigint generated always as identity primary key,
      tenant_id uuid not null,
      payment_id uuid not null,
      invoice_id uuid not null,
      kind text not null check (kind in ('payment', 'advance', 'refund', 'bounce')),
      fine_minor bigint not null default 0,
      principal_minor bigint not null default 0,
      created_at timestamptz not null default now(),
      check (fine_minor <> 0 or principal_minor <> 0),
      foreign key (tenant_id, payment_id) references app.fee_payment (tenant_id, id),
      foreign key (tenant_id, invoice_id) references app.fee_invoice (tenant_id, id)
    )`);
  await run(
    sql`create index fee_allocation_payment_idx on app.fee_allocation (tenant_id, payment_id)`,
  );
  await run(
    sql`create index fee_allocation_invoice_idx on app.fee_allocation (tenant_id, invoice_id)`,
  );

  await run(sql`
    create table app.fee_refund (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      payment_id uuid not null,
      amount_minor bigint not null check (amount_minor > 0),
      method text not null check (method in ('gateway', 'manual')),
      status text not null default 'succeeded' check (status in ('processing', 'succeeded', 'failed')),
      reason text not null check (length(reason) between 1 and 500),
      reference text check (length(reference) <= 120),
      gateway_ref text,
      idempotency_key text not null,
      -- What the refund took back, so a refund the gateway later fails can be undone exactly.
      reversed jsonb not null default '[]',
      advance_minor bigint not null default 0,
      created_by_user_id uuid,
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, idempotency_key),
      foreign key (tenant_id, payment_id) references app.fee_payment (tenant_id, id)
    )`);

  await run(sql`
    create table app.fee_webhook_event (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      account_id uuid not null,
      event_id text not null,
      event_type text not null,
      payload jsonb not null,
      status text not null default 'received' check (status in ('received', 'processed', 'ignored', 'failed')),
      error text,
      received_at timestamptz not null default now(),
      processed_at timestamptz,
      unique (tenant_id, id),
      unique (tenant_id, account_id, event_id),
      foreign key (tenant_id, account_id) references app.gateway_account (tenant_id, id) on delete cascade
    )`);

  // The simulated gateway's own books (local, dev and test): what it "settled".
  await run(sql`
    create table app.simulated_gateway_txn (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      account_id uuid not null,
      kind text not null check (kind in ('payment', 'refund', 'payout', 'deposit')),
      ref text not null,
      amount_minor bigint not null,
      fee_minor bigint not null default 0,
      tax_minor bigint not null default 0,
      currency text not null,
      notes jsonb not null default '{}',
      status text not null default 'succeeded' check (status in ('succeeded', 'failed')),
      settled_on date not null,
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, account_id, ref),
      foreign key (tenant_id, account_id) references app.gateway_account (tenant_id, id) on delete cascade
    )`);

  await run(sql`
    create table app.reconciliation_run (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      account_id uuid not null,
      on_date date not null,
      status text not null default 'running'
        check (status in ('running', 'matched', 'discrepancies', 'failed')),
      counts jsonb not null default '{}',
      error text,
      started_at timestamptz not null default now(),
      finished_at timestamptz,
      unique (tenant_id, id),
      unique (tenant_id, account_id, on_date),
      foreign key (tenant_id, account_id) references app.gateway_account (tenant_id, id) on delete cascade
    )`);
  await run(sql`
    create table app.reconciliation_item (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      run_id uuid not null,
      outcome text not null
        check (outcome in ('matched', 'recovered', 'missing_in_records', 'missing_at_gateway', 'amount_mismatch')),
      kind text not null check (kind in ('payment', 'refund', 'payout', 'deposit')),
      gateway_ref text,
      our_amount_minor bigint,
      gateway_amount_minor bigint,
      fee_minor bigint not null default 0,
      tax_minor bigint not null default 0,
      payment_id uuid,
      note text,
      unique (tenant_id, id),
      foreign key (tenant_id, run_id) references app.reconciliation_run (tenant_id, id) on delete cascade
    )`);

  // ---------------------------------------------------------------- ledger (D10)
  await run(sql`
    create table app.ledger_account (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null references app.tenant (tenant_id) on delete cascade,
      key text not null check (length(key) between 1 and 120),
      name text not null check (length(name) between 1 and 160),
      type text not null check (type in ('asset', 'liability', 'income', 'expense', 'equity')),
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, key)
    )`);

  await run(sql`
    create table app.ledger_entry (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null references app.tenant (tenant_id) on delete cascade,
      branch_id uuid,
      kind text not null check (length(kind) between 1 and 40),
      occurred_on date not null,
      memo text not null check (length(memo) between 1 and 300),
      source_type text,
      source_id uuid,
      mode text check (mode in ('bypass', 'platform')),
      idempotency_key text not null,
      reverses_entry_id uuid,
      created_by_user_id uuid,
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, idempotency_key),
      foreign key (tenant_id, reverses_entry_id) references app.ledger_entry (tenant_id, id)
    )`);
  await run(sql`create index ledger_entry_day_idx on app.ledger_entry (tenant_id, occurred_on)`);
  await run(
    sql`create index ledger_entry_source_idx on app.ledger_entry (tenant_id, source_type, source_id)`,
  );
  await run(sql`create unique index ledger_entry_reversal_idx on app.ledger_entry (tenant_id, reverses_entry_id)
    where reverses_entry_id is not null`);

  await run(sql`
    create table app.ledger_posting (
      id bigint generated always as identity primary key,
      tenant_id uuid not null,
      entry_id uuid not null,
      account_id uuid not null,
      amount_minor bigint not null check (amount_minor <> 0),
      currency text not null check (currency ~ '^[A-Z]{3}$'),
      foreign key (tenant_id, entry_id) references app.ledger_entry (tenant_id, id) on delete cascade,
      foreign key (tenant_id, account_id) references app.ledger_account (tenant_id, id)
    )`);
  await run(sql`create index ledger_posting_entry_idx on app.ledger_posting (tenant_id, entry_id)`);
  await run(
    sql`create index ledger_posting_account_idx on app.ledger_posting (tenant_id, account_id)`,
  );

  // Checked when the transaction commits, after every posting of an entry is in. The
  // posting trigger also covers postings added later to an entry committed earlier.
  await run(sql`
    create function app.check_ledger_balance() returns trigger
    language plpgsql as $$
    declare
      entry uuid;
    begin
      -- Separate branches: plpgsql reads every NEW field an expression names.
      if tg_table_name = 'ledger_entry' then
        entry := new.id;
      else
        entry := new.entry_id;
      end if;
      if not exists (select 1 from app.ledger_entry where tenant_id = new.tenant_id and id = entry) then
        return null;
      end if;
      if (select count(*) from app.ledger_posting where tenant_id = new.tenant_id and entry_id = entry) < 2 then
        raise exception 'ledger entry % has fewer than two postings', entry using errcode = '23514';
      end if;
      if exists (
        select 1 from app.ledger_posting
        where tenant_id = new.tenant_id and entry_id = entry
        group by currency having sum(amount_minor) <> 0
      ) then
        raise exception 'ledger entry % does not balance', entry using errcode = '23514';
      end if;
      return null;
    end $$`);
  await run(sql`
    create constraint trigger ledger_entry_balanced after insert on app.ledger_entry
      deferrable initially deferred for each row execute function app.check_ledger_balance()`);
  await run(sql`
    create constraint trigger ledger_posting_balanced after insert on app.ledger_posting
      deferrable initially deferred for each row execute function app.check_ledger_balance()`);

  // ---------------------------------------------------------------- platform balance, deposits
  await run(sql`
    create table app.platform_balance (
      tenant_id uuid not null references app.tenant (tenant_id) on delete cascade,
      currency text not null check (currency ~ '^[A-Z]{3}$'),
      balance_minor bigint not null default 0 check (balance_minor >= 0),
      updated_at timestamptz not null default now(),
      primary key (tenant_id, currency)
    )`);

  await run(sql`
    create table app.deposit (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null references app.tenant (tenant_id) on delete cascade,
      amount_minor bigint not null check (amount_minor > 0),
      currency text not null,
      reference text not null check (length(reference) between 1 and 120),
      note text check (length(note) <= 500),
      created_by_user_id uuid,
      created_at timestamptz not null default now(),
      unique (tenant_id, id)
    )`);

  await run(sql`
    create table app.expense (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      branch_id uuid,
      category text not null check (category in
        ('salaries', 'rent', 'utilities', 'supplies', 'maintenance', 'transport', 'events', 'marketing', 'taxes', 'other')),
      amount_minor bigint not null check (amount_minor > 0),
      currency text not null,
      spent_on date not null,
      paid_from text not null check (paid_from in ('cash', 'bank')),
      payee text check (length(payee) <= 200),
      reference text check (length(reference) <= 120),
      note text check (length(note) <= 500),
      voided_at timestamptz,
      void_reason text check (length(void_reason) <= 500),
      created_by_user_id uuid,
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      foreign key (tenant_id, branch_id) references app.branch (tenant_id, id)
    )`);

  await run(sql`
    create table app.payout (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      branch_id uuid,
      purpose text not null check (purpose in ('salary', 'vendor', 'refund', 'other')),
      payee_name text not null check (length(payee_name) between 1 and 200),
      payee_account text check (length(payee_account) <= 200),
      amount_minor bigint not null check (amount_minor > 0),
      currency text not null,
      mode text not null check (mode in ('bypass', 'platform')),
      status text not null default 'pending_approval'
        check (status in ('pending_approval', 'rejected', 'processing', 'paid', 'failed')),
      reference text check (length(reference) <= 120),
      note text check (length(note) <= 500),
      gateway_account_id uuid,
      gateway_ref text,
      failure_reason text,
      created_by_user_id uuid not null,
      decided_by_user_id uuid,
      decided_at timestamptz,
      paid_at timestamptz,
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      check (decided_by_user_id is null or decided_by_user_id <> created_by_user_id),
      foreign key (tenant_id, branch_id) references app.branch (tenant_id, id),
      foreign key (tenant_id, gateway_account_id) references app.gateway_account (tenant_id, id)
    )`);
  await run(sql`create index payout_status_idx on app.payout (tenant_id, status)`);

  for (const t of [
    'fee_setting',
    'fee_head',
    'fee_structure',
    'fee_instalment',
    'fee_structure_line',
    'concession_type',
    'student_concession',
    'fee_invoice',
    'fee_invoice_line',
    'receipt_counter',
    'gateway_account',
    'fee_checkout',
    'fee_payment',
    'fee_allocation',
    'fee_refund',
    'fee_webhook_event',
    'simulated_gateway_txn',
    'reconciliation_run',
    'reconciliation_item',
    'ledger_account',
    'ledger_entry',
    'ledger_posting',
    'platform_balance',
    'deposit',
    'expense',
    'payout',
  ]) {
    await run(sql`select app.enable_tenant_rls(${sql.lit(`app.${t}`)}::regclass)`);
  }

  // The ledger and allocations are append-only for the application (D10): corrections
  // are reversals. Tenant deletion runs as the owner (purge_tenant).
  await run(
    sql`revoke update, delete, truncate on app.ledger_entry, app.ledger_posting from edusaas_app`,
  );
  await run(sql`revoke update, delete, truncate on app.fee_allocation from edusaas_app`);

  // ---------------------------------------------------------------- notifications
  await run(sql`alter table app.notification drop constraint notification_kind_check`);
  await run(sql`alter table app.notification add constraint notification_kind_check
    check (kind in ('attendance_alert', 'attendance_corrected', 'fee_reminder', 'fee_receipt'))`);

  // Tenants with fee work for the nightly tick (reminders, fines, reconciliation).
  await run(sql`
    create function app.fee_tick_tenants()
    returns table (tenant_id uuid)
    language sql stable security definer set search_path = pg_catalog, app as $$
      select tenant_id from app.fee_setting
      union
      select distinct tenant_id from app.gateway_account where status = 'active'
      union
      select distinct tenant_id from app.fee_invoice where status in ('open', 'partly_paid')
    $$`);
  await run(sql`revoke execute on function app.fee_tick_tenants() from public`);
  await run(sql`grant execute on function app.fee_tick_tenants() to edusaas_app`);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  const run = (q: ReturnType<typeof sql>) => q.execute(db);
  await run(sql`drop function app.fee_tick_tenants()`);
  await run(sql`delete from app.notification where kind in ('fee_reminder', 'fee_receipt')`);
  await run(sql`alter table app.notification drop constraint notification_kind_check`);
  await run(sql`alter table app.notification add constraint notification_kind_check
    check (kind in ('attendance_alert', 'attendance_corrected'))`);
  for (const t of [
    'payout',
    'expense',
    'deposit',
    'platform_balance',
    'ledger_posting',
    'ledger_entry',
    'ledger_account',
    'reconciliation_item',
    'reconciliation_run',
    'simulated_gateway_txn',
    'fee_webhook_event',
    'fee_refund',
    'fee_allocation',
    'fee_payment',
    'fee_checkout',
    'gateway_account',
    'receipt_counter',
    'fee_invoice_line',
    'fee_invoice',
    'student_concession',
    'concession_type',
    'fee_structure_line',
    'fee_instalment',
    'fee_structure',
    'fee_head',
    'fee_setting',
  ]) {
    await run(sql`drop table ${sql.raw(`app.${t}`)}`);
  }
  await run(sql`drop function app.check_ledger_balance()`);
}

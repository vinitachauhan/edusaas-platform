import { sql, type Kysely } from 'kysely';

/**
 * Phase 12 in each region (ADR 0014):
 *   - vehicles, routes, stops, student assignments and transport charges
 *   - trips with live positions, stop events and boarding marks
 *   - hostels, rooms, beds, allocations, charges and roll calls; hostel visits
 *     on the existing visitor log
 *   - library settings, titles, copies and loans with fines
 *   - inventory items, purchases and stock movements (on_hand can never go below zero)
 *   - attendance and GPS devices as principals: keys stored as hashes,
 *     enrolment codes and every raw punch
 *   - the 'device' actor type, the 'device' student attendance source,
 *     three notification kinds
 *   - four new role templates (driver, transport manager, warden, librarian)
 *     for existing institution tenants, and devices.manage for org owners and managers
 * Every table is tenant-scoped with forced RLS and composite (tenant_id, id) keys.
 * Migration SQL stays ASCII-only (the test cluster's encoding is WIN1252).
 */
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
];
const KINDS_AFTER = [...KINDS_BEFORE, 'bus_approaching', 'bus_boarding', 'hostel_absent'];
const SOURCES_BEFORE = ['manual', 'scan', 'offline', 'approved_change', 'live'];
const SOURCES_AFTER = [...SOURCES_BEFORE, 'device'];
const ACTORS_BEFORE = ['user', 'impersonation', 'system', 'platform'];
const ACTORS_AFTER = [...ACTORS_BEFORE, 'device'];
const list = (xs: string[]) => sql.raw(xs.map((x) => `'${x}'`).join(', '));

/**
 * The role templates as packages/permissions/src/roles.ts defines them on 2026-12-24.
 * New tenants get them from provisioning; this seeds tenants that already exist.
 */
const NEW_ROLES = [
  {
    key: 'driver',
    name: 'Driver',
    description: 'Runs their own bus routes: live location and boarding marks.',
    defaultScope: 'self',
    allowedScopes: ['self'],
    permissions: ['transport.track', 'transport.view'],
  },
  {
    key: 'transport_manager',
    name: 'Transport manager',
    description: 'Vehicles, routes, stops, assignments, transport fees and GPS devices.',
    defaultScope: 'branch',
    allowedScopes: ['branch', 'tenant'],
    permissions: [
      'transport.manage',
      'transport.view',
      'devices.manage',
      'students.view',
      'org.structure.view',
    ],
  },
  {
    key: 'warden',
    name: 'Warden',
    description: 'Hostel rooms and beds, allocation, roll call and hostel visitors.',
    defaultScope: 'branch',
    allowedScopes: ['branch', 'tenant'],
    permissions: [
      'hostel.manage',
      'hostel.view',
      'visitors.manage',
      'students.view',
      'org.structure.view',
    ],
  },
  {
    key: 'librarian',
    name: 'Librarian',
    description: 'Library catalogue, issue and return, fines.',
    defaultScope: 'branch',
    allowedScopes: ['branch', 'tenant'],
    permissions: ['library.manage', 'library.view', 'students.view', 'org.structure.view'],
  },
];
const INSTITUTION_TYPES = ['school', 'college', 'coaching'];
const LIFTED = ['tenant', 'role', 'role_permission', 'role_assignment'];

const TABLES = [
  'vehicle',
  'device',
  'device_enrolment',
  'device_punch',
  'transport_route',
  'route_stop',
  'transport_assignment',
  'transport_charge',
  'trip',
  'trip_position',
  'trip_stop_event',
  'trip_boarding',
  'hostel',
  'hostel_room',
  'hostel_bed',
  'hostel_allocation',
  'hostel_charge',
  'hostel_roll_call',
  'hostel_roll_entry',
  'library_setting',
  'library_title',
  'library_copy',
  'library_loan',
  'inventory_item',
  'inventory_purchase',
  'inventory_purchase_line',
  'inventory_movement',
];

export async function up(db: Kysely<unknown>): Promise<void> {
  const run = (q: ReturnType<typeof sql>) => q.execute(db);

  // ---------------------------------------------------------------- vehicles and devices
  await run(sql`
    create table app.vehicle (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      branch_id uuid not null,
      registration_no text not null check (length(registration_no) between 1 and 30),
      kind text not null default 'bus' check (kind in ('bus', 'van', 'car', 'other')),
      capacity int not null check (capacity between 1 and 200),
      note text check (length(note) <= 500),
      last_latitude double precision check (last_latitude between -90 and 90),
      last_longitude double precision check (last_longitude between -180 and 180),
      last_position_at timestamptz,
      archived_at timestamptz,
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, registration_no),
      foreign key (tenant_id, branch_id) references app.branch (tenant_id, id)
    )`);

  await run(sql`
    create table app.device (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      branch_id uuid not null,
      name text not null check (length(name) between 1 and 80),
      kind text not null check (kind in ('attendance', 'gps')),
      vendor text check (length(vendor) <= 80),
      vehicle_id uuid,
      key_prefix text not null check (key_prefix ~ '^[a-z0-9]{8}$'),
      key_hash bytea not null unique,
      last_seen_at timestamptz,
      revoked_at timestamptz,
      created_by_user_id uuid not null,
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      check (vehicle_id is null or kind = 'gps'),
      foreign key (tenant_id, branch_id) references app.branch (tenant_id, id),
      foreign key (tenant_id, vehicle_id) references app.vehicle (tenant_id, id) on delete set null (vehicle_id)
    )`);

  await run(sql`
    create table app.device_enrolment (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      branch_id uuid not null,
      code text not null check (length(code) between 1 and 64),
      student_id uuid,
      staff_id uuid,
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, branch_id, code),
      check (num_nonnulls(student_id, staff_id) = 1),
      foreign key (tenant_id, branch_id) references app.branch (tenant_id, id) on delete cascade,
      foreign key (tenant_id, student_id) references app.student (tenant_id, id) on delete cascade,
      foreign key (tenant_id, staff_id) references app.staff (tenant_id, id) on delete cascade
    )`);

  // Every raw punch, kept so a retried batch changes nothing and unknown codes can be fixed.
  await run(sql`
    create table app.device_punch (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      device_id uuid not null,
      code text not null check (length(code) between 1 and 64),
      punched_at timestamptz not null,
      direction text not null default 'unknown' check (direction in ('in', 'out', 'unknown')),
      received_at timestamptz not null default now(),
      result text not null check (result in ('applied', 'unknown_code', 'ignored', 'rejected')),
      reason text check (length(reason) <= 200),
      student_id uuid,
      staff_id uuid,
      unique (tenant_id, id),
      unique (tenant_id, device_id, code, punched_at),
      foreign key (tenant_id, device_id) references app.device (tenant_id, id) on delete cascade,
      foreign key (tenant_id, student_id) references app.student (tenant_id, id) on delete set null (student_id),
      foreign key (tenant_id, staff_id) references app.staff (tenant_id, id) on delete set null (staff_id)
    )`);
  await run(
    sql`create index device_punch_recent_idx on app.device_punch (tenant_id, device_id, received_at desc)`,
  );

  // ---------------------------------------------------------------- routes, stops, assignments
  await run(sql`
    create table app.transport_route (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      branch_id uuid not null,
      name text not null check (length(name) between 1 and 80),
      code text check (length(code) between 1 and 20),
      vehicle_id uuid,
      driver_staff_id uuid,
      attendant_staff_id uuid,
      fee_minor bigint not null default 0 check (fee_minor >= 0),
      archived_at timestamptz,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, branch_id, name),
      foreign key (tenant_id, branch_id) references app.branch (tenant_id, id),
      foreign key (tenant_id, vehicle_id) references app.vehicle (tenant_id, id) on delete set null (vehicle_id),
      foreign key (tenant_id, driver_staff_id) references app.staff (tenant_id, id) on delete set null (driver_staff_id),
      foreign key (tenant_id, attendant_staff_id) references app.staff (tenant_id, id) on delete set null (attendant_staff_id)
    )`);

  await run(sql`
    create table app.route_stop (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      route_id uuid not null,
      seq int not null check (seq between 1 and 200),
      name text not null check (length(name) between 1 and 120),
      latitude double precision not null check (latitude between -90 and 90),
      longitude double precision not null check (longitude between -180 and 180),
      radius_m int not null default 150 check (radius_m between 20 and 2000),
      pickup_time time,
      drop_time time,
      fee_minor bigint check (fee_minor >= 0),
      archived_at timestamptz,
      unique (tenant_id, id),
      foreign key (tenant_id, route_id) references app.transport_route (tenant_id, id) on delete cascade
    )`);
  await run(sql`create unique index route_stop_seq_idx on app.route_stop (tenant_id, route_id, seq)
    where archived_at is null`);

  await run(sql`
    create table app.transport_assignment (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      student_id uuid not null,
      route_id uuid not null,
      stop_id uuid not null,
      direction text not null default 'both' check (direction in ('both', 'pickup', 'drop')),
      starts_on date not null,
      ends_on date,
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      check (ends_on is null or ends_on >= starts_on),
      foreign key (tenant_id, student_id) references app.student (tenant_id, id) on delete cascade,
      foreign key (tenant_id, route_id) references app.transport_route (tenant_id, id),
      foreign key (tenant_id, stop_id) references app.route_stop (tenant_id, id)
    )`);
  // One active assignment per student.
  await run(sql`create unique index transport_assignment_active_idx
    on app.transport_assignment (tenant_id, student_id) where ends_on is null`);
  await run(sql`create index transport_assignment_route_idx
    on app.transport_assignment (tenant_id, route_id) where ends_on is null`);

  // One invoice per assignment and billing period.
  await run(sql`
    create table app.transport_charge (
      tenant_id uuid not null,
      assignment_id uuid not null,
      period_label text not null check (length(period_label) between 1 and 40),
      invoice_id uuid not null,
      created_at timestamptz not null default now(),
      primary key (tenant_id, assignment_id, period_label),
      foreign key (tenant_id, assignment_id) references app.transport_assignment (tenant_id, id) on delete cascade,
      foreign key (tenant_id, invoice_id) references app.fee_invoice (tenant_id, id) on delete cascade
    )`);

  // ---------------------------------------------------------------- trips and live location
  await run(sql`
    create table app.trip (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      route_id uuid not null,
      vehicle_id uuid,
      driver_staff_id uuid,
      direction text not null check (direction in ('pickup', 'drop')),
      on_date date not null,
      status text not null default 'running' check (status in ('running', 'completed', 'cancelled')),
      source text not null check (source in ('app', 'device', 'console')),
      started_at timestamptz not null default now(),
      ended_at timestamptz,
      started_by_user_id uuid,
      last_latitude double precision check (last_latitude between -90 and 90),
      last_longitude double precision check (last_longitude between -180 and 180),
      last_speed_kmh real check (last_speed_kmh >= 0),
      last_heading real check (last_heading >= 0 and last_heading < 360),
      last_accuracy_m real check (last_accuracy_m >= 0),
      last_position_at timestamptz,
      unique (tenant_id, id),
      check ((status = 'running') = (ended_at is null)),
      foreign key (tenant_id, route_id) references app.transport_route (tenant_id, id) on delete cascade,
      foreign key (tenant_id, vehicle_id) references app.vehicle (tenant_id, id) on delete set null (vehicle_id),
      foreign key (tenant_id, driver_staff_id) references app.staff (tenant_id, id) on delete set null (driver_staff_id)
    )`);
  // One trip per route, direction and day (a cancelled one can be started again).
  await run(sql`create unique index trip_route_day_idx on app.trip (tenant_id, route_id, on_date, direction)
    where status <> 'cancelled'`);
  await run(sql`create unique index trip_vehicle_running_idx on app.trip (tenant_id, vehicle_id)
    where status = 'running' and vehicle_id is not null`);

  await run(sql`
    create table app.trip_position (
      tenant_id uuid not null,
      trip_id uuid not null,
      recorded_at timestamptz not null,
      received_at timestamptz not null default now(),
      latitude double precision not null check (latitude between -90 and 90),
      longitude double precision not null check (longitude between -180 and 180),
      speed_kmh real check (speed_kmh >= 0),
      heading real check (heading >= 0 and heading < 360),
      accuracy_m real check (accuracy_m >= 0),
      primary key (tenant_id, trip_id, recorded_at),
      foreign key (tenant_id, trip_id) references app.trip (tenant_id, id) on delete cascade
    )`);
  await run(sql`create index trip_position_received_idx on app.trip_position (received_at)`);

  await run(sql`
    create table app.trip_stop_event (
      tenant_id uuid not null,
      trip_id uuid not null,
      stop_id uuid not null,
      kind text not null check (kind in ('arrived', 'departed')),
      at timestamptz not null,
      primary key (tenant_id, trip_id, stop_id, kind),
      foreign key (tenant_id, trip_id) references app.trip (tenant_id, id) on delete cascade,
      foreign key (tenant_id, stop_id) references app.route_stop (tenant_id, id) on delete cascade
    )`);

  await run(sql`
    create table app.trip_boarding (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      trip_id uuid not null,
      student_id uuid not null,
      stop_id uuid,
      event text not null check (event in ('boarded', 'dropped', 'absent')),
      at timestamptz not null default now(),
      source text not null check (source in ('app', 'device')),
      by_user_id uuid,
      unique (tenant_id, id),
      unique (tenant_id, trip_id, student_id, event),
      foreign key (tenant_id, trip_id) references app.trip (tenant_id, id) on delete cascade,
      foreign key (tenant_id, student_id) references app.student (tenant_id, id) on delete cascade,
      foreign key (tenant_id, stop_id) references app.route_stop (tenant_id, id) on delete set null (stop_id)
    )`);

  // ---------------------------------------------------------------- hostel
  await run(sql`
    create table app.hostel (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      branch_id uuid not null,
      name text not null check (length(name) between 1 and 80),
      kind text not null check (kind in ('boys', 'girls', 'mixed')),
      warden_staff_id uuid,
      archived_at timestamptz,
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, branch_id, name),
      foreign key (tenant_id, branch_id) references app.branch (tenant_id, id),
      foreign key (tenant_id, warden_staff_id) references app.staff (tenant_id, id) on delete set null (warden_staff_id)
    )`);

  await run(sql`
    create table app.hostel_room (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      hostel_id uuid not null,
      name text not null check (length(name) between 1 and 40),
      floor text check (length(floor) <= 20),
      fee_minor bigint not null default 0 check (fee_minor >= 0),
      archived_at timestamptz,
      unique (tenant_id, id),
      unique (tenant_id, hostel_id, name),
      foreign key (tenant_id, hostel_id) references app.hostel (tenant_id, id) on delete cascade
    )`);

  await run(sql`
    create table app.hostel_bed (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      room_id uuid not null,
      label text not null check (length(label) between 1 and 20),
      archived_at timestamptz,
      unique (tenant_id, id),
      unique (tenant_id, room_id, label),
      foreign key (tenant_id, room_id) references app.hostel_room (tenant_id, id) on delete cascade
    )`);

  await run(sql`
    create table app.hostel_allocation (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      hostel_id uuid not null,
      bed_id uuid not null,
      student_id uuid not null,
      starts_on date not null,
      ends_on date,
      end_reason text check (length(end_reason) <= 200),
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      check (ends_on is null or ends_on >= starts_on),
      foreign key (tenant_id, hostel_id) references app.hostel (tenant_id, id),
      foreign key (tenant_id, bed_id) references app.hostel_bed (tenant_id, id),
      foreign key (tenant_id, student_id) references app.student (tenant_id, id) on delete cascade
    )`);
  // One active allocation per student and per bed.
  await run(sql`create unique index hostel_allocation_student_idx
    on app.hostel_allocation (tenant_id, student_id) where ends_on is null`);
  await run(sql`create unique index hostel_allocation_bed_idx
    on app.hostel_allocation (tenant_id, bed_id) where ends_on is null`);

  await run(sql`
    create table app.hostel_charge (
      tenant_id uuid not null,
      allocation_id uuid not null,
      period_label text not null check (length(period_label) between 1 and 40),
      invoice_id uuid not null,
      created_at timestamptz not null default now(),
      primary key (tenant_id, allocation_id, period_label),
      foreign key (tenant_id, allocation_id) references app.hostel_allocation (tenant_id, id) on delete cascade,
      foreign key (tenant_id, invoice_id) references app.fee_invoice (tenant_id, id) on delete cascade
    )`);

  await run(sql`
    create table app.hostel_roll_call (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      hostel_id uuid not null,
      on_date date not null,
      session text not null check (session in ('morning', 'night')),
      taken_by_user_id uuid not null,
      taken_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, hostel_id, on_date, session),
      foreign key (tenant_id, hostel_id) references app.hostel (tenant_id, id) on delete cascade
    )`);

  await run(sql`
    create table app.hostel_roll_entry (
      tenant_id uuid not null,
      roll_call_id uuid not null,
      student_id uuid not null,
      status text not null check (status in ('present', 'absent', 'leave')),
      note text check (length(note) <= 300),
      primary key (tenant_id, roll_call_id, student_id),
      foreign key (tenant_id, roll_call_id) references app.hostel_roll_call (tenant_id, id) on delete cascade,
      foreign key (tenant_id, student_id) references app.student (tenant_id, id) on delete cascade
    )`);

  await run(sql`alter table app.visitor add column hostel_id uuid`);
  await run(sql`alter table app.visitor add constraint visitor_hostel_fk
    foreign key (tenant_id, hostel_id) references app.hostel (tenant_id, id) on delete set null (hostel_id)`);

  // ---------------------------------------------------------------- library
  await run(sql`
    create table app.library_setting (
      tenant_id uuid primary key references app.tenant (tenant_id) on delete cascade,
      loan_days int not null default 14 check (loan_days between 1 and 365),
      max_loans int not null default 3 check (max_loans between 1 and 50),
      fine_per_day_minor bigint not null default 0 check (fine_per_day_minor >= 0),
      fine_cap_minor bigint check (fine_cap_minor >= 0),
      updated_at timestamptz not null default now()
    )`);

  await run(sql`
    create table app.library_title (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      branch_id uuid not null,
      title text not null check (length(title) between 1 and 300),
      authors text check (length(authors) <= 300),
      isbn text check (isbn ~ '^[0-9X-]{10,17}$'),
      publisher text check (length(publisher) <= 200),
      published_year int check (published_year between 1400 and 2200),
      subject text check (length(subject) <= 120),
      kind text not null default 'book' check (kind in ('book', 'periodical', 'media', 'other')),
      replacement_minor bigint check (replacement_minor >= 0),
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      foreign key (tenant_id, branch_id) references app.branch (tenant_id, id)
    )`);
  await run(
    sql`create index library_title_search_idx on app.library_title (tenant_id, lower(title))`,
  );

  await run(sql`
    create table app.library_copy (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      title_id uuid not null,
      accession_no text not null check (length(accession_no) between 1 and 40),
      shelf text check (length(shelf) <= 40),
      status text not null default 'available' check (status in ('available', 'on_loan', 'lost', 'withdrawn')),
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, accession_no),
      foreign key (tenant_id, title_id) references app.library_title (tenant_id, id) on delete cascade
    )`);

  await run(sql`
    create table app.library_loan (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      copy_id uuid not null,
      branch_id uuid not null,
      student_id uuid,
      staff_id uuid,
      issued_at timestamptz not null default now(),
      issued_by_user_id uuid not null,
      due_on date not null,
      returned_at timestamptz,
      returned_by_user_id uuid,
      outcome text check (outcome in ('returned', 'lost')),
      fine_minor bigint not null default 0 check (fine_minor >= 0),
      fine_status text not null default 'none'
        check (fine_status in ('none', 'pending', 'invoiced', 'waived', 'settled_outside')),
      fine_invoice_id uuid,
      waive_reason text check (length(waive_reason) <= 300),
      unique (tenant_id, id),
      check (num_nonnulls(student_id, staff_id) = 1),
      check ((returned_at is null) = (outcome is null)),
      check ((fine_status = 'none') = (fine_minor = 0)),
      check ((fine_status = 'invoiced') = (fine_invoice_id is not null)),
      foreign key (tenant_id, copy_id) references app.library_copy (tenant_id, id) on delete cascade,
      foreign key (tenant_id, branch_id) references app.branch (tenant_id, id),
      foreign key (tenant_id, student_id) references app.student (tenant_id, id) on delete cascade,
      foreign key (tenant_id, staff_id) references app.staff (tenant_id, id) on delete cascade,
      foreign key (tenant_id, fine_invoice_id) references app.fee_invoice (tenant_id, id)
    )`);
  // A copy is on one open loan at most.
  await run(sql`create unique index library_loan_open_idx on app.library_loan (tenant_id, copy_id)
    where returned_at is null`);
  await run(sql`create index library_loan_student_idx on app.library_loan (tenant_id, student_id)
    where student_id is not null`);
  await run(sql`create index library_loan_staff_idx on app.library_loan (tenant_id, staff_id)
    where staff_id is not null`);

  // ---------------------------------------------------------------- inventory
  await run(sql`
    create table app.inventory_item (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      branch_id uuid not null,
      name text not null check (length(name) between 1 and 120),
      sku text check (length(sku) between 1 and 40),
      kind text not null check (kind in ('asset', 'consumable')),
      unit text not null default 'pcs' check (length(unit) between 1 and 20),
      reorder_level numeric(12, 3) not null default 0 check (reorder_level >= 0),
      on_hand numeric(12, 3) not null default 0 check (on_hand >= 0),
      archived_at timestamptz,
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, branch_id, name),
      foreign key (tenant_id, branch_id) references app.branch (tenant_id, id)
    )`);
  await run(sql`create unique index inventory_item_sku_idx on app.inventory_item (tenant_id, sku)
    where sku is not null`);

  await run(sql`
    create table app.inventory_purchase (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      branch_id uuid not null,
      supplier text not null check (length(supplier) between 1 and 200),
      invoice_no text check (length(invoice_no) <= 60),
      purchased_on date not null,
      paid_from text not null check (paid_from in ('bank', 'cash', 'payable')),
      currency text not null check (currency ~ '^[A-Z]{3}$'),
      total_minor bigint not null check (total_minor > 0),
      note text check (length(note) <= 500),
      created_by_user_id uuid not null,
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      foreign key (tenant_id, branch_id) references app.branch (tenant_id, id)
    )`);

  await run(sql`
    create table app.inventory_purchase_line (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      purchase_id uuid not null,
      item_id uuid not null,
      quantity numeric(12, 3) not null check (quantity > 0),
      unit_cost_minor bigint not null check (unit_cost_minor >= 0),
      amount_minor bigint not null check (amount_minor >= 0),
      unique (tenant_id, id),
      foreign key (tenant_id, purchase_id) references app.inventory_purchase (tenant_id, id) on delete cascade,
      foreign key (tenant_id, item_id) references app.inventory_item (tenant_id, id)
    )`);

  await run(sql`
    create table app.inventory_movement (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      item_id uuid not null,
      kind text not null check (kind in ('purchase', 'issue', 'return', 'adjust', 'dispose')),
      quantity numeric(12, 3) not null check (quantity <> 0),
      purchase_id uuid,
      issued_to text check (length(issued_to) <= 200),
      staff_id uuid,
      note text check (length(note) <= 500),
      by_user_id uuid not null,
      at timestamptz not null default now(),
      unique (tenant_id, id),
      check (kind = 'adjust' or (kind in ('purchase', 'return')) = (quantity > 0)),
      check ((kind = 'purchase') = (purchase_id is not null)),
      foreign key (tenant_id, item_id) references app.inventory_item (tenant_id, id) on delete cascade,
      foreign key (tenant_id, purchase_id) references app.inventory_purchase (tenant_id, id) on delete cascade,
      foreign key (tenant_id, staff_id) references app.staff (tenant_id, id) on delete set null (staff_id)
    )`);
  await run(
    sql`create index inventory_movement_item_idx on app.inventory_movement (tenant_id, item_id, at desc)`,
  );

  // Stock changes only by movements; the item's on_hand check refuses going below zero.
  await run(sql`
    create function app.inventory_apply_movement() returns trigger language plpgsql as $$
    begin
      if tg_op = 'INSERT' then
        update app.inventory_item set on_hand = on_hand + new.quantity
          where tenant_id = new.tenant_id and id = new.item_id;
        return new;
      end if;
      raise exception 'inventory movements cannot be changed; record a new movement'
        using errcode = 'P0001';
    end $$`);
  await run(sql`create trigger inventory_movement_apply after insert on app.inventory_movement
    for each row execute function app.inventory_apply_movement()`);
  await run(sql`create trigger inventory_movement_guard before update on app.inventory_movement
    for each row execute function app.inventory_apply_movement()`);

  for (const t of TABLES) {
    await run(sql`select app.enable_tenant_rls(${sql.lit(`app.${t}`)}::regclass)`);
  }

  // The transport clock: organisations with trips left running or positions past retention.
  await run(sql`
    create function app.transport_tick_tenants(p_positions_before timestamptz, p_trips_before timestamptz)
    returns table (tenant_id uuid)
    language sql stable security definer set search_path = pg_catalog, app as $$
      select tenant_id from app.trip where status = 'running' and started_at < p_trips_before
      union
      select tenant_id from app.trip_position where received_at < p_positions_before
    $$`);
  for (const t of ['trip', 'trip_position']) {
    await run(
      sql`create policy definer_lookup on ${sql.raw(`app.${t}`)} for select to current_user using (true)`,
    );
  }
  await run(
    sql`revoke execute on function app.transport_tick_tenants(timestamptz, timestamptz) from public`,
  );
  await run(
    sql`grant execute on function app.transport_tick_tenants(timestamptz, timestamptz) to edusaas_app`,
  );

  // ---------------------------------------------------------------- other tables
  await run(sql`alter table app.attendance_record drop constraint attendance_record_source_check`);
  await run(sql`alter table app.attendance_record add constraint attendance_record_source_check
    check (source in (${list(SOURCES_AFTER)}))`);

  await run(sql`alter table app.audit_log drop constraint audit_log_actor_type_check`);
  await run(sql`alter table app.audit_log add constraint audit_log_actor_type_check
    check (actor_type in (${list(ACTORS_AFTER)}))`);

  await run(sql`alter table app.notification drop constraint notification_kind_check`);
  await run(sql`alter table app.notification add constraint notification_kind_check
    check (kind in (${list(KINDS_AFTER)}))`);

  // ---------------------------------------------------------------- roles for existing tenants
  // Forced RLS hides rows from the owner, so lift it while seeding.
  for (const t of LIFTED)
    await run(sql`alter table ${sql.raw(`app.${t}`)} no force row level security`);
  for (const r of NEW_ROLES) {
    await run(sql`
      insert into app.role (tenant_id, template_key, name, description, default_scope, allowed_scopes)
      select t.tenant_id, ${r.key}, ${r.name}, ${r.description}, ${r.defaultScope},
             ${sql.raw(`array[${r.allowedScopes.map((s) => `'${s}'`).join(', ')}]::text[]`)}
        from app.tenant t
       where t.org_type in (${list(INSTITUTION_TYPES)})
      on conflict do nothing`);
    await run(sql`
      insert into app.role_permission (tenant_id, role_id, permission_key)
      select r.tenant_id, r.id, p.key
        from app.role r
        cross join unnest(${sql.raw(`array[${r.permissions.map((k) => `'${k}'`).join(', ')}]::text[]`)}) as p(key)
       where r.template_key = ${r.key}
      on conflict do nothing`);
  }
  await run(sql`
    insert into app.role_permission (tenant_id, role_id, permission_key)
    select r.tenant_id, r.id, 'devices.manage'
      from app.role r
     where r.template_key in ('org_owner', 'manager')
    on conflict do nothing`);
  for (const t of LIFTED)
    await run(sql`alter table ${sql.raw(`app.${t}`)} force row level security`);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  const run = (q: ReturnType<typeof sql>) => q.execute(db);
  const keys = list(NEW_ROLES.map((r) => r.key));
  for (const t of LIFTED)
    await run(sql`alter table ${sql.raw(`app.${t}`)} no force row level security`);
  await run(sql`delete from app.role_assignment
    where role_id in (select id from app.role where template_key in (${keys}))`);
  await run(sql`delete from app.role where template_key in (${keys})`);
  await run(sql`delete from app.role_permission where permission_key = 'devices.manage'`);
  for (const t of LIFTED)
    await run(sql`alter table ${sql.raw(`app.${t}`)} force row level security`);

  await run(sql`delete from app.notification where kind not in (${list(KINDS_BEFORE)})`);
  await run(sql`alter table app.notification drop constraint notification_kind_check`);
  await run(sql`alter table app.notification add constraint notification_kind_check
    check (kind in (${list(KINDS_BEFORE)}))`);
  // The audit log is append-only: entries made by devices stay, so the old check is not validated.
  await run(sql`alter table app.audit_log drop constraint audit_log_actor_type_check`);
  await run(sql`alter table app.audit_log add constraint audit_log_actor_type_check
    check (actor_type in (${list(ACTORS_BEFORE)})) not valid`);
  await run(sql`update app.attendance_record set source = 'scan' where source = 'device'`);
  await run(sql`alter table app.attendance_record drop constraint attendance_record_source_check`);
  await run(sql`alter table app.attendance_record add constraint attendance_record_source_check
    check (source in (${list(SOURCES_BEFORE)}))`);

  for (const t of ['trip', 'trip_position']) {
    await run(sql`drop policy definer_lookup on ${sql.raw(`app.${t}`)}`);
  }
  await run(sql`drop function app.transport_tick_tenants(timestamptz, timestamptz)`);
  await run(sql`alter table app.visitor drop constraint visitor_hostel_fk`);
  await run(sql`alter table app.visitor drop column hostel_id`);
  await run(sql`drop trigger inventory_movement_guard on app.inventory_movement`);
  await run(sql`drop trigger inventory_movement_apply on app.inventory_movement`);
  for (const t of [...TABLES].reverse()) {
    await run(sql`drop table ${sql.raw(`app.${t}`)}`);
  }
  await run(sql`drop function app.inventory_apply_movement()`);
}

import { sql, type Kysely } from 'kysely';

/**
 * Phase 5 in each region (ADR 0007):
 *   - terminology overrides, branch details and working days
 *   - academic years, terms, holidays; rooms, bell schedules, periods
 *   - student profile fields, yearly enrolment (promotion history), guardians,
 *     sibling links, staff records, documents
 *   - admissions pipeline, certificate templates and issued certificates
 *   - consent purposes and append-only consent records (Q10)
 *   - per-tenant counters, and the 'import' data-job kind
 * Every table is tenant-scoped with forced RLS and composite (tenant_id, id) keys.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  const run = (q: ReturnType<typeof sql>) => q.execute(db);

  // ---------------------------------------------------------------- tenant and branch
  await run(sql`alter table app.tenant
    add column terminology jsonb not null default '{}' check (jsonb_typeof(terminology) = 'object'),
    add column people_defaults_at timestamptz`);

  await run(sql`alter table app.branch
    add column address text check (length(address) <= 500),
    add column phone text check (length(phone) <= 40),
    add column working_days smallint[] not null default '{1,2,3,4,5}'
      check (working_days <@ '{1,2,3,4,5,6,7}'::smallint[] and cardinality(working_days) >= 1),
    add column archived_at timestamptz`);

  // Per-tenant number sequences (enquiry numbers, admission numbers, certificate serials).
  await run(sql`
    create table app.counter (
      tenant_id uuid not null references app.tenant (tenant_id) on delete cascade,
      key text not null check (length(key) between 1 and 60),
      value bigint not null default 0,
      primary key (tenant_id, key)
    )`);

  // ---------------------------------------------------------------- calendar
  await run(sql`
    create table app.academic_year (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null references app.tenant (tenant_id) on delete cascade,
      name text not null check (length(name) between 1 and 60),
      starts_on date not null,
      ends_on date not null,
      is_current boolean not null default false,
      closed_at timestamptz,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, name),
      check (ends_on > starts_on)
    )`);
  await run(
    sql`create unique index academic_year_current_idx on app.academic_year (tenant_id) where is_current`,
  );

  await run(sql`
    create table app.term (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      academic_year_id uuid not null,
      name text not null check (length(name) between 1 and 60),
      starts_on date not null,
      ends_on date not null,
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, academic_year_id, name),
      check (ends_on >= starts_on),
      foreign key (tenant_id, academic_year_id) references app.academic_year (tenant_id, id) on delete cascade
    )`);

  await run(sql`
    create table app.holiday (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null references app.tenant (tenant_id) on delete cascade,
      branch_id uuid,
      name text not null check (length(name) between 1 and 120),
      kind text not null default 'holiday' check (kind in ('holiday', 'vacation', 'extra_working_day')),
      starts_on date not null,
      ends_on date not null,
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      check (ends_on >= starts_on),
      foreign key (tenant_id, branch_id) references app.branch (tenant_id, id) on delete cascade
    )`);
  await run(sql`create index holiday_range_idx on app.holiday (tenant_id, starts_on, ends_on)`);

  // ---------------------------------------------------------------- rooms, bells, periods
  await run(sql`
    create table app.room (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      branch_id uuid not null,
      name text not null check (length(name) between 1 and 80),
      code text check (length(code) <= 20),
      kind text not null default 'classroom' check (kind in ('classroom', 'lab', 'hall', 'other')),
      capacity int check (capacity between 1 and 10000),
      archived_at timestamptz,
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, branch_id, name),
      foreign key (tenant_id, branch_id) references app.branch (tenant_id, id) on delete cascade
    )`);

  await run(sql`
    create table app.bell_schedule (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      branch_id uuid not null,
      name text not null check (length(name) between 1 and 80),
      days smallint[] not null default '{1,2,3,4,5}'
        check (days <@ '{1,2,3,4,5,6,7}'::smallint[] and cardinality(days) >= 1),
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, branch_id, name),
      foreign key (tenant_id, branch_id) references app.branch (tenant_id, id) on delete cascade
    )`);

  await run(sql`
    create table app.period (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      bell_schedule_id uuid not null,
      position int not null check (position between 1 and 50),
      name text not null check (length(name) between 1 and 60),
      kind text not null default 'period' check (kind in ('period', 'break', 'assembly')),
      starts_at time not null,
      ends_at time not null,
      unique (tenant_id, id),
      unique (tenant_id, bell_schedule_id, position),
      check (ends_at > starts_at),
      foreign key (tenant_id, bell_schedule_id) references app.bell_schedule (tenant_id, id) on delete cascade
    )`);

  // ---------------------------------------------------------------- groups
  await run(sql`alter table app.academic_group
    add column academic_year_id uuid,
    add column code text check (length(code) <= 20),
    add column capacity int check (capacity between 1 and 10000),
    add column room_id uuid,
    add column sort_order int not null default 0,
    add column archived_at timestamptz,
    add constraint academic_group_name_len check (length(name) between 1 and 120),
    add constraint academic_group_year_fk foreign key (tenant_id, academic_year_id)
      references app.academic_year (tenant_id, id) on delete set null (academic_year_id),
    add constraint academic_group_room_fk foreign key (tenant_id, room_id)
      references app.room (tenant_id, id) on delete set null (room_id)`);
  // Sibling names are unique among live groups at one level of one branch.
  await run(sql`create unique index academic_group_sibling_name_idx on app.academic_group
    (tenant_id, branch_id, coalesce(parent_id, '00000000-0000-0000-0000-000000000000'::uuid), lower(name))
    where archived_at is null`);

  // ---------------------------------------------------------------- students
  await run(sql`alter table app.student
    add column date_of_birth date,
    add column gender text check (gender in ('female', 'male', 'other', 'undisclosed')),
    add column status text not null default 'active'
      check (status in ('active', 'left', 'graduated', 'transferred')),
    add column admitted_on date,
    add column roll_no text check (length(roll_no) <= 20),
    add column email text check (length(email) <= 254),
    add column phone text check (length(phone) <= 40),
    add column address text check (length(address) <= 500),
    add column blood_group text check (blood_group in ('A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-')),
    add column medical_notes text check (length(medical_notes) <= 2000),
    add column left_on date,
    add column leaving_reason text check (length(leaving_reason) <= 500),
    add column updated_at timestamptz not null default now(),
    add constraint student_name_len check (length(full_name) between 1 and 200)`);
  await run(sql`create index student_group_idx on app.student (tenant_id, group_id)`);
  await run(sql`create index student_name_idx on app.student (tenant_id, lower(full_name))`);

  await run(sql`
    create table app.student_enrolment (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      student_id uuid not null,
      academic_year_id uuid not null,
      group_id uuid not null,
      roll_no text check (length(roll_no) <= 20),
      status text not null default 'active'
        check (status in ('active', 'promoted', 'repeated', 'left', 'graduated', 'transferred')),
      started_on date,
      ended_on date,
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, student_id, academic_year_id),
      foreign key (tenant_id, student_id) references app.student (tenant_id, id) on delete cascade,
      foreign key (tenant_id, academic_year_id) references app.academic_year (tenant_id, id),
      foreign key (tenant_id, group_id) references app.academic_group (tenant_id, id)
    )`);
  await run(
    sql`create index student_enrolment_group_idx on app.student_enrolment (tenant_id, group_id)`,
  );

  await run(sql`
    create table app.guardian (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null references app.tenant (tenant_id) on delete cascade,
      full_name text not null check (length(full_name) between 1 and 200),
      phone text check (length(phone) <= 40),
      email text check (length(email) <= 254),
      occupation text check (length(occupation) <= 120),
      address text check (length(address) <= 500),
      membership_id uuid,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, membership_id),
      foreign key (tenant_id, membership_id) references app.membership (tenant_id, id) on delete set null (membership_id)
    )`);
  await run(sql`create index guardian_phone_idx on app.guardian (tenant_id, phone)`);
  await run(sql`create index guardian_email_idx on app.guardian (tenant_id, lower(email))`);

  await run(sql`
    create table app.student_guardian (
      tenant_id uuid not null,
      student_id uuid not null,
      guardian_id uuid not null,
      relationship text not null default 'guardian'
        check (relationship in ('mother', 'father', 'guardian', 'grandparent', 'sibling', 'other')),
      is_primary boolean not null default false,
      emergency_contact boolean not null default true,
      created_at timestamptz not null default now(),
      primary key (tenant_id, student_id, guardian_id),
      foreign key (tenant_id, student_id) references app.student (tenant_id, id) on delete cascade,
      foreign key (tenant_id, guardian_id) references app.guardian (tenant_id, id) on delete cascade
    )`);
  await run(
    sql`create index student_guardian_guardian_idx on app.student_guardian (tenant_id, guardian_id)`,
  );

  // Stored once per pair, smaller id first.
  await run(sql`
    create table app.sibling_link (
      tenant_id uuid not null,
      student_id uuid not null,
      sibling_id uuid not null,
      created_at timestamptz not null default now(),
      primary key (tenant_id, student_id, sibling_id),
      check (student_id < sibling_id),
      foreign key (tenant_id, student_id) references app.student (tenant_id, id) on delete cascade,
      foreign key (tenant_id, sibling_id) references app.student (tenant_id, id) on delete cascade
    )`);

  // ---------------------------------------------------------------- staff
  await run(sql`
    create table app.staff (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      branch_id uuid not null,
      department_id uuid,
      membership_id uuid,
      full_name text not null check (length(full_name) between 1 and 200),
      employee_no text check (length(employee_no) between 1 and 40),
      designation text check (length(designation) <= 120),
      email text check (length(email) <= 254),
      phone text check (length(phone) <= 40),
      date_of_birth date,
      gender text check (gender in ('female', 'male', 'other', 'undisclosed')),
      joined_on date,
      qualifications text check (length(qualifications) <= 2000),
      address text check (length(address) <= 500),
      status text not null default 'active' check (status in ('active', 'left')),
      left_on date,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, employee_no),
      unique (tenant_id, membership_id),
      foreign key (tenant_id, branch_id) references app.branch (tenant_id, id),
      foreign key (tenant_id, department_id) references app.department (tenant_id, id) on delete set null (department_id),
      foreign key (tenant_id, membership_id) references app.membership (tenant_id, id) on delete set null (membership_id)
    )`);
  await run(sql`create index staff_name_idx on app.staff (tenant_id, lower(full_name))`);

  await run(sql`
    create table app.staff_subject (
      tenant_id uuid not null,
      staff_id uuid not null,
      subject_id uuid not null,
      primary key (tenant_id, staff_id, subject_id),
      foreign key (tenant_id, staff_id) references app.staff (tenant_id, id) on delete cascade,
      foreign key (tenant_id, subject_id) references app.subject (tenant_id, id) on delete cascade
    )`);

  // ---------------------------------------------------------------- documents
  await run(sql`
    create table app.document (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      student_id uuid,
      staff_id uuid,
      category text not null check (category in ('birth_certificate', 'photo', 'id_proof', 'address_proof',
        'previous_marksheet', 'transfer_certificate', 'medical', 'qualification', 'consent_form', 'other')),
      title text not null check (length(title) between 1 and 200),
      file_key text not null,
      filename text not null check (length(filename) between 1 and 200),
      content_type text not null,
      size_bytes int not null check (size_bytes > 0),
      uploaded_by_user_id uuid,
      created_at timestamptz not null default now(),
      deleted_at timestamptz,
      unique (tenant_id, id),
      check ((student_id is null) <> (staff_id is null)),
      foreign key (tenant_id, student_id) references app.student (tenant_id, id) on delete cascade,
      foreign key (tenant_id, staff_id) references app.staff (tenant_id, id) on delete cascade
    )`);
  await run(sql`create index document_student_idx on app.document (tenant_id, student_id)`);
  await run(sql`create index document_staff_idx on app.document (tenant_id, staff_id)`);

  // ---------------------------------------------------------------- admissions
  await run(sql`
    create table app.admission_enquiry (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      number bigint not null,
      branch_id uuid not null,
      academic_year_id uuid,
      group_id uuid,
      child_name text not null check (length(child_name) between 1 and 200),
      date_of_birth date,
      gender text check (gender in ('female', 'male', 'other', 'undisclosed')),
      guardian_name text not null check (length(guardian_name) between 1 and 200),
      guardian_phone text check (length(guardian_phone) <= 40),
      guardian_email text check (length(guardian_email) <= 254),
      relationship text not null default 'guardian'
        check (relationship in ('mother', 'father', 'guardian', 'grandparent', 'sibling', 'other')),
      source text not null default 'walk_in'
        check (source in ('walk_in', 'phone', 'website', 'referral', 'event', 'other')),
      stage text not null default 'enquiry'
        check (stage in ('enquiry', 'visit', 'test', 'offer', 'admitted', 'rejected', 'withdrawn')),
      assigned_to_membership_id uuid,
      visit_at timestamptz,
      test_at timestamptz,
      test_score numeric(6, 2),
      offer_expires_on date,
      notes text check (length(notes) <= 4000),
      student_id uuid,
      created_by_user_id uuid,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, number),
      check (guardian_phone is not null or guardian_email is not null),
      foreign key (tenant_id, branch_id) references app.branch (tenant_id, id),
      foreign key (tenant_id, academic_year_id) references app.academic_year (tenant_id, id) on delete set null (academic_year_id),
      foreign key (tenant_id, group_id) references app.academic_group (tenant_id, id) on delete set null (group_id),
      foreign key (tenant_id, assigned_to_membership_id) references app.membership (tenant_id, id) on delete set null (assigned_to_membership_id),
      foreign key (tenant_id, student_id) references app.student (tenant_id, id) on delete set null (student_id)
    )`);
  await run(
    sql`create index admission_enquiry_stage_idx on app.admission_enquiry (tenant_id, stage, updated_at desc)`,
  );

  await run(sql`
    create table app.admission_event (
      id bigint generated always as identity primary key,
      tenant_id uuid not null,
      enquiry_id uuid not null,
      from_stage text,
      to_stage text not null,
      note text check (length(note) <= 2000),
      actor_user_id uuid,
      at timestamptz not null default now(),
      foreign key (tenant_id, enquiry_id) references app.admission_enquiry (tenant_id, id) on delete cascade
    )`);
  await run(
    sql`create index admission_event_enquiry_idx on app.admission_event (tenant_id, enquiry_id, at)`,
  );

  // ---------------------------------------------------------------- certificates
  await run(sql`
    create table app.certificate_template (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null references app.tenant (tenant_id) on delete cascade,
      kind text not null check (kind in ('id_card', 'transfer_certificate', 'bonafide', 'custom')),
      name text not null check (length(name) between 1 and 120),
      title text not null check (length(title) between 1 and 200),
      body text not null check (length(body) between 1 and 20000),
      archived_at timestamptz,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, name)
    )`);

  await run(sql`
    create table app.issued_certificate (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      template_id uuid not null,
      kind text not null check (kind in ('id_card', 'transfer_certificate', 'bonafide', 'custom')),
      serial text not null,
      student_id uuid not null,
      title text not null,
      body text not null,
      data jsonb not null default '{}',
      issued_by_user_id uuid,
      issued_at timestamptz not null default now(),
      revoked_at timestamptz,
      revoke_reason text check (length(revoke_reason) <= 500),
      unique (tenant_id, id),
      unique (tenant_id, kind, serial),
      foreign key (tenant_id, template_id) references app.certificate_template (tenant_id, id),
      foreign key (tenant_id, student_id) references app.student (tenant_id, id) on delete cascade
    )`);
  await run(sql`create unique index issued_certificate_one_tc_idx on app.issued_certificate (tenant_id, student_id)
    where kind = 'transfer_certificate' and revoked_at is null`);
  await run(
    sql`create index issued_certificate_student_idx on app.issued_certificate (tenant_id, student_id, issued_at desc)`,
  );

  // ---------------------------------------------------------------- consent (Q10)
  await run(sql`
    create table app.consent_purpose (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null references app.tenant (tenant_id) on delete cascade,
      key text not null check (key ~ '^[a-z0-9_]{2,60}$'),
      title text not null check (length(title) between 1 and 200),
      description text not null check (length(description) between 1 and 4000),
      version int not null default 1 check (version >= 1),
      required boolean not null default false,
      archived_at timestamptz,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, key)
    )`);

  await run(sql`
    create table app.consent_record (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      purpose_id uuid not null,
      purpose_version int not null,
      student_id uuid not null,
      status text not null check (status in ('given', 'refused', 'withdrawn')),
      given_by_name text not null check (length(given_by_name) between 1 and 200),
      relationship text not null check (relationship in
        ('mother', 'father', 'guardian', 'grandparent', 'sibling', 'self', 'other')),
      given_by_membership_id uuid,
      method text not null check (method in ('online', 'paper', 'verbal')),
      evidence_document_id uuid,
      note text check (length(note) <= 1000),
      recorded_by_user_id uuid,
      at timestamptz not null default now(),
      unique (tenant_id, id),
      foreign key (tenant_id, purpose_id) references app.consent_purpose (tenant_id, id),
      foreign key (tenant_id, student_id) references app.student (tenant_id, id) on delete cascade,
      foreign key (tenant_id, given_by_membership_id) references app.membership (tenant_id, id) on delete set null (given_by_membership_id),
      foreign key (tenant_id, evidence_document_id) references app.document (tenant_id, id) on delete set null (evidence_document_id)
    )`);
  await run(
    sql`create index consent_record_latest_idx on app.consent_record (tenant_id, student_id, purpose_id, at desc)`,
  );

  // ---------------------------------------------------------------- RLS
  for (const t of [
    'counter',
    'academic_year',
    'term',
    'holiday',
    'room',
    'bell_schedule',
    'period',
    'student_enrolment',
    'guardian',
    'student_guardian',
    'sibling_link',
    'staff',
    'staff_subject',
    'document',
    'admission_enquiry',
    'admission_event',
    'certificate_template',
    'issued_certificate',
    'consent_purpose',
    'consent_record',
  ]) {
    await run(sql`select app.enable_tenant_rls(${sql.lit(`app.${t}`)}::regclass)`);
  }
  // Consent and pipeline history are append-only for the application (tenant deletion
  // runs as the owner through app.purge_tenant).
  await run(sql`revoke update, delete, truncate on app.consent_record from edusaas_app`);
  await run(sql`revoke update, delete, truncate on app.admission_event from edusaas_app`);

  // ---------------------------------------------------------------- data jobs: imports
  await run(sql`alter table app.data_job drop constraint data_job_kind_check`);
  await run(sql`alter table app.data_job add constraint data_job_kind_check
    check (kind in ('tenant_export', 'person_export', 'tenant_deletion', 'import'))`);

  // ---------------------------------------------------------------- new permissions for template roles
  await run(sql`alter table app.role no force row level security`);
  await run(sql`alter table app.role_permission no force row level security`);
  await run(sql`
    insert into app.role_permission (tenant_id, role_id, permission_key)
    select r.tenant_id, r.id, p.key
    from app.role r
    cross join (values ('consent.manage'), ('consent.give')) as p (key)
    where (p.key = 'consent.manage' and r.template_key in ('org_owner', 'director', 'principal', 'vice_principal', 'receptionist'))
       or (p.key = 'consent.give' and r.template_key in ('parent', 'student'))
    on conflict do nothing`);
  await run(sql`alter table app.role force row level security`);
  await run(sql`alter table app.role_permission force row level security`);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  const run = (q: ReturnType<typeof sql>) => q.execute(db);
  await run(sql`alter table app.role_permission no force row level security`);
  await run(
    sql`delete from app.role_permission where permission_key in ('consent.manage', 'consent.give')`,
  );
  await run(sql`alter table app.role_permission force row level security`);
  await run(sql`delete from app.data_job where kind = 'import'`);
  await run(sql`alter table app.data_job drop constraint data_job_kind_check`);
  await run(sql`alter table app.data_job add constraint data_job_kind_check
    check (kind in ('tenant_export', 'person_export', 'tenant_deletion'))`);
  for (const t of [
    'consent_record',
    'consent_purpose',
    'issued_certificate',
    'certificate_template',
    'admission_event',
    'admission_enquiry',
    'document',
    'staff_subject',
    'staff',
    'sibling_link',
    'student_guardian',
    'guardian',
    'student_enrolment',
  ]) {
    await run(sql`drop table ${sql.raw(`app.${t}`)}`);
  }
  await run(sql`drop index app.student_name_idx`);
  await run(sql`drop index app.student_group_idx`);
  await run(sql`alter table app.student
    drop constraint student_name_len,
    drop column date_of_birth, drop column gender, drop column status, drop column admitted_on,
    drop column roll_no, drop column email, drop column phone, drop column address,
    drop column blood_group, drop column medical_notes, drop column left_on,
    drop column leaving_reason, drop column updated_at`);
  await run(sql`drop index app.academic_group_sibling_name_idx`);
  await run(sql`alter table app.academic_group
    drop constraint academic_group_room_fk, drop constraint academic_group_year_fk,
    drop constraint academic_group_name_len,
    drop column academic_year_id, drop column code, drop column capacity, drop column room_id,
    drop column sort_order, drop column archived_at`);
  for (const t of [
    'period',
    'bell_schedule',
    'room',
    'holiday',
    'term',
    'academic_year',
    'counter',
  ]) {
    await run(sql`drop table ${sql.raw(`app.${t}`)}`);
  }
  await run(sql`alter table app.branch
    drop column address, drop column phone, drop column working_days, drop column archived_at`);
  await run(sql`alter table app.tenant drop column terminology, drop column people_defaults_at`);
}

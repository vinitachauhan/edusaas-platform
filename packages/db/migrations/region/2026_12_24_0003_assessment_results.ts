import { sql, type Kysely } from 'kysely';

/**
 * Phase 7 in each region (ADR 0009):
 *   - grading schemes with append-only versions
 *   - assessments, components (the exam schedule), mark sheets and marks
 *   - result sets with weights, result revisions, remarks, sign-offs, holds, report cards
 *   - report-card templates and the results setting (fee-dues hold)
 *   - question bank, online tests and attempts
 *   - data-job kinds for result computation and report-card generation
 * Every table is tenant-scoped with forced RLS and composite (tenant_id, id) keys.
 * Migration SQL stays ASCII-only (the test cluster's encoding is WIN1252).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  const run = (q: ReturnType<typeof sql>) => q.execute(db);

  // ---------------------------------------------------------------- grading schemes
  await run(sql`
    create table app.grading_scheme (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      name text not null,
      template_key text,
      archived_at timestamptz,
      created_by_user_id uuid,
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, name)
    )`);
  await run(sql`
    create table app.grading_scheme_version (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      scheme_id uuid not null,
      version int not null check (version > 0),
      rules jsonb not null,
      note text,
      created_by_user_id uuid,
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, scheme_id, version),
      foreign key (tenant_id, scheme_id) references app.grading_scheme (tenant_id, id) on delete cascade
    )`);

  await run(sql`
    create table app.report_card_template (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      name text not null,
      options jsonb not null default '{}'::jsonb,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, name)
    )`);

  await run(sql`
    create table app.result_setting (
      tenant_id uuid primary key,
      hold_for_fee_dues boolean not null default false,
      updated_at timestamptz not null default now()
    )`);

  // ---------------------------------------------------------------- assessments
  await run(sql`
    create table app.assessment (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      branch_id uuid not null,
      academic_year_id uuid not null,
      term_id uuid,
      group_id uuid not null,
      name text not null,
      kind text not null check (kind in
        ('exam', 'unit_test', 'class_test', 'assignment', 'project', 'practical', 'online_test')),
      starts_on date not null,
      ends_on date,
      lock_on date,
      locks_at timestamptz,
      created_by_user_id uuid,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      unique (tenant_id, id),
      check (ends_on is null or ends_on >= starts_on),
      foreign key (tenant_id, branch_id) references app.branch (tenant_id, id) on delete cascade,
      foreign key (tenant_id, academic_year_id) references app.academic_year (tenant_id, id) on delete cascade,
      foreign key (tenant_id, term_id) references app.term (tenant_id, id) on delete set null (term_id),
      foreign key (tenant_id, group_id) references app.academic_group (tenant_id, id) on delete cascade
    )`);
  await run(
    sql`create index assessment_group on app.assessment (tenant_id, academic_year_id, group_id)`,
  );

  await run(sql`
    create table app.assessment_component (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      assessment_id uuid not null,
      subject_id uuid not null,
      name text not null default 'Theory',
      max_marks numeric(6,2) not null check (max_marks > 0),
      pass_marks numeric(6,2) check (pass_marks is null or pass_marks >= 0),
      credits numeric(4,1) check (credits is null or credits >= 0),
      exam_date date,
      starts_at time,
      ends_at time,
      room_id uuid,
      sort_order int not null default 0,
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, assessment_id, subject_id, name),
      check (pass_marks is null or pass_marks <= max_marks),
      check (ends_at is null or starts_at is null or ends_at > starts_at),
      foreign key (tenant_id, assessment_id) references app.assessment (tenant_id, id) on delete cascade,
      foreign key (tenant_id, subject_id) references app.subject (tenant_id, id),
      foreign key (tenant_id, room_id) references app.room (tenant_id, id) on delete set null (room_id)
    )`);

  await run(sql`
    create table app.mark_sheet (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      component_id uuid not null,
      group_id uuid not null,
      status text not null default 'draft' check (status in ('draft', 'submitted', 'moderated', 'approved')),
      submitted_by_user_id uuid,
      submitted_at timestamptz,
      moderated_by_user_id uuid,
      moderated_at timestamptz,
      approved_by_user_id uuid,
      approved_at timestamptz,
      returned_note text,
      updated_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, component_id, group_id),
      foreign key (tenant_id, component_id) references app.assessment_component (tenant_id, id) on delete cascade,
      foreign key (tenant_id, group_id) references app.academic_group (tenant_id, id) on delete cascade
    )`);

  await run(sql`
    create table app.mark (
      tenant_id uuid not null,
      component_id uuid not null,
      student_id uuid not null,
      score numeric(6,2) check (score is null or score >= 0),
      status text not null default 'scored' check (status in ('scored', 'absent', 'exempt')),
      entered_by_user_id uuid,
      updated_at timestamptz not null default now(),
      primary key (tenant_id, component_id, student_id),
      check (status = 'scored' or score is null),
      foreign key (tenant_id, component_id) references app.assessment_component (tenant_id, id) on delete cascade,
      foreign key (tenant_id, student_id) references app.student (tenant_id, id) on delete cascade
    )`);
  await run(sql`create index mark_student on app.mark (tenant_id, student_id)`);

  // ---------------------------------------------------------------- results
  await run(sql`
    create table app.result_set (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      branch_id uuid not null,
      academic_year_id uuid not null,
      term_id uuid,
      group_id uuid not null,
      name text not null,
      scheme_version_id uuid not null,
      template_id uuid,
      rank_scope text not null default 'none' check (rank_scope in ('none', 'section', 'class')),
      show_percentile boolean not null default false,
      status text not null default 'draft' check (status in ('draft', 'computing', 'computed', 'publishing', 'published')),
      revision int not null default 0,
      published_revision int,
      stale boolean not null default false,
      job_id uuid,
      computed_at timestamptz,
      published_at timestamptz,
      published_by_user_id uuid,
      created_by_user_id uuid,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      unique (tenant_id, id),
      foreign key (tenant_id, branch_id) references app.branch (tenant_id, id) on delete cascade,
      foreign key (tenant_id, academic_year_id) references app.academic_year (tenant_id, id) on delete cascade,
      foreign key (tenant_id, term_id) references app.term (tenant_id, id) on delete set null (term_id),
      foreign key (tenant_id, group_id) references app.academic_group (tenant_id, id) on delete cascade,
      foreign key (tenant_id, scheme_version_id) references app.grading_scheme_version (tenant_id, id),
      foreign key (tenant_id, template_id) references app.report_card_template (tenant_id, id) on delete set null (template_id)
    )`);

  await run(sql`
    create table app.result_set_assessment (
      tenant_id uuid not null,
      result_set_id uuid not null,
      assessment_id uuid not null,
      weight numeric(6,2) not null check (weight > 0),
      primary key (tenant_id, result_set_id, assessment_id),
      foreign key (tenant_id, result_set_id) references app.result_set (tenant_id, id) on delete cascade,
      foreign key (tenant_id, assessment_id) references app.assessment (tenant_id, id)
    )`);
  await run(
    sql`create index result_set_assessment_a on app.result_set_assessment (tenant_id, assessment_id)`,
  );

  await run(sql`
    create table app.result (
      tenant_id uuid not null,
      result_set_id uuid not null,
      revision int not null,
      student_id uuid not null,
      group_id uuid not null,
      scheme_version_id uuid not null,
      percentage numeric(6,2),
      grade text,
      gpa numeric(5,2),
      cgpa numeric(5,2),
      outcome text not null check (outcome in ('pass', 'fail', 'incomplete')),
      rank int,
      percentile numeric(5,1),
      subjects jsonb not null,
      attendance jsonb,
      computed_at timestamptz not null default now(),
      primary key (tenant_id, result_set_id, revision, student_id),
      foreign key (tenant_id, result_set_id) references app.result_set (tenant_id, id) on delete cascade,
      foreign key (tenant_id, student_id) references app.student (tenant_id, id) on delete cascade,
      foreign key (tenant_id, scheme_version_id) references app.grading_scheme_version (tenant_id, id)
    )`);
  await run(sql`create index result_student on app.result (tenant_id, student_id)`);

  await run(sql`
    create table app.result_remark (
      tenant_id uuid not null,
      result_set_id uuid not null,
      student_id uuid not null,
      remark text not null,
      updated_by_user_id uuid,
      updated_at timestamptz not null default now(),
      primary key (tenant_id, result_set_id, student_id),
      foreign key (tenant_id, result_set_id) references app.result_set (tenant_id, id) on delete cascade,
      foreign key (tenant_id, student_id) references app.student (tenant_id, id) on delete cascade
    )`);

  await run(sql`
    create table app.result_signoff (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      result_set_id uuid not null,
      revision int not null,
      kind text not null check (kind in ('class', 'principal')),
      group_id uuid,
      signed_by_user_id uuid,
      signer_name text not null,
      signed_at timestamptz not null default now(),
      unique (tenant_id, id),
      check ((kind = 'class') = (group_id is not null)),
      foreign key (tenant_id, result_set_id) references app.result_set (tenant_id, id) on delete cascade,
      foreign key (tenant_id, group_id) references app.academic_group (tenant_id, id) on delete cascade
    )`);
  await run(sql`create unique index result_signoff_one on app.result_signoff
    (tenant_id, result_set_id, revision, kind, coalesce(group_id, '00000000-0000-0000-0000-000000000000'::uuid))`);

  await run(sql`
    create table app.result_hold (
      tenant_id uuid not null,
      result_set_id uuid not null,
      student_id uuid not null,
      reason text not null check (reason in ('fee_dues', 'other')),
      note text,
      created_by_user_id uuid,
      created_at timestamptz not null default now(),
      primary key (tenant_id, result_set_id, student_id),
      foreign key (tenant_id, result_set_id) references app.result_set (tenant_id, id) on delete cascade,
      foreign key (tenant_id, student_id) references app.student (tenant_id, id) on delete cascade
    )`);

  await run(sql`
    create table app.report_card (
      tenant_id uuid not null,
      result_set_id uuid not null,
      revision int not null,
      student_id uuid not null,
      file_key text not null,
      size_bytes bigint not null,
      generated_at timestamptz not null default now(),
      primary key (tenant_id, result_set_id, revision, student_id),
      foreign key (tenant_id, result_set_id) references app.result_set (tenant_id, id) on delete cascade,
      foreign key (tenant_id, student_id) references app.student (tenant_id, id) on delete cascade
    )`);

  // ---------------------------------------------------------------- online tests
  await run(sql`
    create table app.question (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      branch_id uuid not null,
      group_id uuid not null,
      subject_id uuid not null,
      text text not null,
      options jsonb not null,
      correct text[] not null check (cardinality(correct) > 0),
      marks numeric(5,2) not null default 1 check (marks > 0),
      difficulty text check (difficulty in ('easy', 'medium', 'hard')),
      tags text[] not null default '{}',
      created_by_user_id uuid,
      archived_at timestamptz,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      unique (tenant_id, id),
      foreign key (tenant_id, branch_id) references app.branch (tenant_id, id) on delete cascade,
      foreign key (tenant_id, group_id) references app.academic_group (tenant_id, id) on delete cascade,
      foreign key (tenant_id, subject_id) references app.subject (tenant_id, id)
    )`);
  await run(sql`create index question_subject on app.question (tenant_id, subject_id, group_id)`);

  await run(sql`
    create table app.online_test (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      branch_id uuid not null,
      group_id uuid not null,
      subject_id uuid not null,
      title text not null,
      instructions text,
      opens_at timestamptz not null,
      closes_at timestamptz not null,
      duration_minutes int not null check (duration_minutes between 1 and 600),
      shuffle boolean not null default true,
      negative_marking numeric(3,2) not null default 0 check (negative_marking between 0 and 1),
      show_score text not null default 'after_submit' check (show_score in ('after_submit', 'after_close', 'never')),
      status text not null default 'draft' check (status in ('draft', 'published')),
      component_id uuid,
      created_by_user_id uuid,
      published_at timestamptz,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      unique (tenant_id, id),
      check (closes_at > opens_at),
      foreign key (tenant_id, branch_id) references app.branch (tenant_id, id) on delete cascade,
      foreign key (tenant_id, group_id) references app.academic_group (tenant_id, id) on delete cascade,
      foreign key (tenant_id, subject_id) references app.subject (tenant_id, id),
      foreign key (tenant_id, component_id) references app.assessment_component (tenant_id, id) on delete set null (component_id)
    )`);

  await run(sql`
    create table app.online_test_question (
      tenant_id uuid not null,
      test_id uuid not null,
      question_id uuid not null,
      position int not null,
      marks numeric(5,2) not null check (marks > 0),
      snapshot jsonb,
      primary key (tenant_id, test_id, question_id),
      foreign key (tenant_id, test_id) references app.online_test (tenant_id, id) on delete cascade,
      foreign key (tenant_id, question_id) references app.question (tenant_id, id)
    )`);

  await run(sql`
    create table app.online_test_attempt (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      test_id uuid not null,
      student_id uuid not null,
      started_at timestamptz not null default now(),
      deadline_at timestamptz not null,
      submitted_at timestamptz,
      question_order text[] not null,
      answers jsonb not null default '{}'::jsonb,
      score numeric(7,2),
      max_score numeric(7,2),
      result jsonb,
      graded_at timestamptz,
      updated_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, test_id, student_id),
      foreign key (tenant_id, test_id) references app.online_test (tenant_id, id) on delete cascade,
      foreign key (tenant_id, student_id) references app.student (tenant_id, id) on delete cascade
    )`);

  for (const t of [
    'grading_scheme',
    'grading_scheme_version',
    'report_card_template',
    'result_setting',
    'assessment',
    'assessment_component',
    'mark_sheet',
    'mark',
    'result_set',
    'result_set_assessment',
    'result',
    'result_remark',
    'result_signoff',
    'result_hold',
    'report_card',
    'question',
    'online_test',
    'online_test_question',
    'online_test_attempt',
  ]) {
    await run(sql`select app.enable_tenant_rls(${sql.lit(`app.${t}`)}::regclass)`);
  }

  // Scheme versions and computed results are snapshots (ADR 0009 §3-4): the application
  // can add them but never rewrite them. Tenant deletion runs as the owner (purge_tenant).
  await run(sql`revoke update, delete, truncate on app.grading_scheme_version from edusaas_app`);
  await run(sql`revoke update, truncate on app.result from edusaas_app`);

  // ---------------------------------------------------------------- data jobs
  await run(sql`alter table app.data_job drop constraint data_job_kind_check`);
  await run(sql`alter table app.data_job add constraint data_job_kind_check
    check (kind in ('tenant_export', 'person_export', 'tenant_deletion', 'import', 'results_compute', 'report_cards'))`);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  const run = (q: ReturnType<typeof sql>) => q.execute(db);
  await run(sql`delete from app.data_job where kind in ('results_compute', 'report_cards')`);
  await run(sql`alter table app.data_job drop constraint data_job_kind_check`);
  await run(sql`alter table app.data_job add constraint data_job_kind_check
    check (kind in ('tenant_export', 'person_export', 'tenant_deletion', 'import'))`);
  for (const t of [
    'online_test_attempt',
    'online_test_question',
    'online_test',
    'question',
    'report_card',
    'result_hold',
    'result_signoff',
    'result_remark',
    'result',
    'result_set_assessment',
    'result_set',
    'mark',
    'mark_sheet',
    'assessment_component',
    'assessment',
    'result_setting',
    'report_card_template',
    'grading_scheme_version',
    'grading_scheme',
  ]) {
    await run(sql`drop table ${sql.raw(`app.${t}`)}`);
  }
}

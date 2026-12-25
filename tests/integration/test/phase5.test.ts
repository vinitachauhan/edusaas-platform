import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { writeXlsx } from '@edusaas/data-jobs';
import {
  api,
  type CoachingFixture,
  mfaSession,
  otpLogin,
  regionSession,
  type SchoolFixture,
  seedCoaching,
  seedSchool,
  startWorld,
  type World,
} from '../src/harness';

type Client = ReturnType<typeof api>;

const PDF = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << >>\n%%EOF\n');
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

/** Fetches a signed /v1/files link from the region that issued it. */
function download(world: World, url: string) {
  const u = new URL(url);
  return request(world.regions.in.url)
    .get(`${u.pathname}${u.search}`)
    .buffer(true)
    .parse((r, cb) => {
      const chunks: Buffer[] = [];
      r.on('data', (c: Buffer) => chunks.push(c));
      r.on('end', () => cb(null, Buffer.concat(chunks)));
    });
}

/** Runs an import to the end and returns its job view. */
async function runImport(
  world: World,
  client: Client,
  query: string,
  bytes: Buffer | Uint8Array,
  type: string,
  name: string,
) {
  const res = await client.upload(`/v1/imports?${query}`, bytes, type, name).expect(201);
  await world.regions.in.jobs.idle();
  const job = await client.get(`/v1/imports/${res.body.id}`).expect(200);
  return job.body as {
    id: string;
    status: string;
    error: string | null;
    result: {
      total: number;
      valid: number;
      imported: number;
      failed: number;
      guardiansCreated: number;
      hasErrorReport: boolean;
      errors: { row: number; column: string; value: string; message: string }[];
    };
  };
}

/**
 * Phase 5 (ADR 0007): organisation setup in each org type's words, calendars, rooms and
 * bells, people records, a 5,000-student import with an error report, admissions,
 * certificates and consent.
 */
describe('Phase 5: organisation setup, people, admissions', () => {
  let world: World;
  let school: SchoolFixture;
  let coaching: CoachingFixture;
  let other: SchoolFixture;
  let owner: Client;
  let ownerUs: Client;
  let ownerOther: Client;
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    world = await startWorld();
    school = await seedSchool(world.regions.in, 'p5school', 'owner@p5school.test');
    other = await seedSchool(world.regions.in, 'p5other', 'owner@p5other.test');
    coaching = await seedCoaching(world.regions.us, 'p5coach', 'owner@p5coach.test');
    owner = api(
      world,
      'in',
      (await mfaSession(world, school.ownerEmail, 'in')).token,
      school.tenantId,
    );
    ownerOther = api(
      world,
      'in',
      (await mfaSession(world, other.ownerEmail, 'in')).token,
      other.tenantId,
    );
    ownerUs = api(
      world,
      'us',
      (await mfaSession(world, coaching.ownerEmail, 'us')).token,
      coaching.tenantId,
    );
  });
  afterAll(async () => world?.close());

  describe('one group hierarchy, named in each org type’s words', () => {
    it('reads "Class 6 Section A" for a school', async () => {
      const t = await owner.get('/v1/tenant').expect(200);
      expect(t.body.tenant.terminology.hierarchy).toEqual(['class', 'section']);
      const c6 = await owner
        .post('/v1/groups', { branchId: school.mainBranch, kind: 'class', name: '6' })
        .expect(201);
      expect(c6.body.displayName).toBe('Class 6');
      const a = await owner
        .post('/v1/groups', {
          branchId: school.mainBranch,
          parentId: c6.body.id,
          kind: 'section',
          name: 'A',
        })
        .expect(201);
      const b = await owner
        .post('/v1/groups', {
          branchId: school.mainBranch,
          parentId: c6.body.id,
          kind: 'section',
          name: 'B',
        })
        .expect(201);
      expect(a.body.displayName).toBe('Class 6 Section A');
      Object.assign(ids, { class6: c6.body.id, sec6A: a.body.id, sec6B: b.body.id });

      // Batches are not a school level; a section cannot hold a class; names are unique per level.
      await owner
        .post('/v1/groups', { branchId: school.mainBranch, kind: 'batch', name: 'X' })
        .expect(400);
      await owner
        .post('/v1/groups', {
          branchId: school.mainBranch,
          parentId: a.body.id,
          kind: 'class',
          name: '9',
        })
        .expect(400);
      await owner
        .post('/v1/groups', {
          branchId: school.mainBranch,
          parentId: c6.body.id,
          kind: 'section',
          name: 'a',
        })
        .expect(409);
    });

    it('reads "JEE 2027 Morning Batch" for an institute, on the same screens', async () => {
      const t = await ownerUs.get('/v1/tenant').expect(200);
      expect(t.body.tenant.terminology.hierarchy).toEqual(['course', 'batch']);
      expect(t.body.tenant.terminology.academicYear.singular).toBe('Session');
      const course = await ownerUs
        .post('/v1/groups', { branchId: coaching.branch, kind: 'course', name: 'JEE 2027' })
        .expect(201);
      const batch = await ownerUs
        .post('/v1/groups', {
          branchId: coaching.branch,
          parentId: course.body.id,
          kind: 'batch',
          name: 'Morning',
        })
        .expect(201);
      expect(batch.body.displayName).toBe('JEE 2027 Morning Batch');
      await ownerUs
        .post('/v1/groups', { branchId: coaching.branch, kind: 'section', name: 'A' })
        .expect(400);

      const s = await ownerUs
        .post('/v1/students', { fullName: 'Arjun Rao', groupId: batch.body.id })
        .expect(201);
      const list = await ownerUs.get(`/v1/students?groupId=${course.body.id}`).expect(200);
      expect(list.body.students.map((x: { group: string }) => x.group)).toEqual([
        'JEE 2027 Morning Batch',
      ]);
      const profile = await ownerUs.get(`/v1/students/${s.body.id}`).expect(200);
      expect(profile.body.group).toBe('JEE 2027 Morning Batch');
      const structure = await ownerUs.get('/v1/structure').expect(200);
      expect(structure.body.groups.map((g: { displayName: string }) => g.displayName)).toContain(
        'JEE 2027 Morning Batch',
      );
    });

    it('lets the organisation rename levels, and validates what it stores', async () => {
      await owner
        .patch('/v1/tenant/terminology', {
          kinds: { class: { singular: 'Grade', plural: 'Grades' } },
          junk: '<b>',
        })
        .expect(200);
      const g = await owner.get(`/v1/groups/${ids.sec6A}`).expect(200);
      expect(g.body.displayName).toBe('Grade 6 Section A');
      await owner.patch('/v1/tenant/terminology', {}).expect(200);
      const back = await owner.get(`/v1/groups/${ids.sec6A}`).expect(200);
      expect(back.body.displayName).toBe('Class 6 Section A');
    });
  });

  describe('calendar, rooms and bells', () => {
    it('keeps years and terms consistent', async () => {
      const y = await owner
        .post('/v1/academic-years', {
          name: '2026-27',
          startsOn: '2026-04-01',
          endsOn: '2027-03-31',
          isCurrent: true,
        })
        .expect(201);
      ids.year = y.body.id;
      await owner
        .post('/v1/academic-years', { name: 'Clash', startsOn: '2027-01-01', endsOn: '2027-12-31' })
        .expect(409);
      const t1 = await owner
        .post('/v1/terms', {
          academicYearId: ids.year,
          name: 'Term 1',
          startsOn: '2026-04-01',
          endsOn: '2026-09-30',
        })
        .expect(201);
      ids.term = t1.body.id;
      await owner
        .post('/v1/terms', {
          academicYearId: ids.year,
          name: 'Overlap',
          startsOn: '2026-09-01',
          endsOn: '2026-12-31',
        })
        .expect(409);
      await owner
        .post('/v1/terms', {
          academicYearId: ids.year,
          name: 'Outside',
          startsOn: '2027-03-01',
          endsOn: '2027-04-30',
        })
        .expect(400);
      const terms = await owner.get(`/v1/academic-years/${ids.year}/terms`).expect(200);
      expect(terms.body).toEqual([
        { id: ids.term, name: 'Term 1', startsOn: '2026-04-01', endsOn: '2026-09-30' },
      ]);
    });

    it('works out working days from the week, holidays and extra working days', async () => {
      await owner
        .patch(`/v1/branches/${school.mainBranch}`, { workingDays: [1, 2, 3, 4, 5, 6] })
        .expect(200);
      const h = await owner
        .post('/v1/holidays', { name: 'Republic Day', startsOn: '2027-01-26' })
        .expect(201);
      ids.holiday = h.body.id;
      await owner
        .post('/v1/holidays', {
          branchId: school.mainBranch,
          name: 'Annual day rehearsal',
          kind: 'extra_working_day',
          startsOn: '2027-01-24',
        })
        .expect(201);
      const days = await owner
        .get(`/v1/calendar/days?branchId=${school.mainBranch}&from=2027-01-23&to=2027-01-26`)
        .expect(200);
      expect(days.body).toEqual([
        { date: '2027-01-23', working: true, reason: null },
        { date: '2027-01-24', working: true, reason: 'Annual day rehearsal' },
        { date: '2027-01-25', working: true, reason: null },
        { date: '2027-01-26', working: false, reason: 'Republic Day' },
      ]);
      const north = await owner
        .get(`/v1/calendar/days?branchId=${school.northBranch}&from=2027-01-24&to=2027-01-24`)
        .expect(200);
      expect(north.body[0]).toEqual({ date: '2027-01-24', working: false, reason: 'weekly_off' });
    });

    it('stores rooms and bell schedules with period durations, refusing overlaps', async () => {
      const room = await owner
        .post('/v1/rooms', { branchId: school.mainBranch, name: 'Room 101', capacity: 40 })
        .expect(201);
      ids.room = room.body.id;
      await owner.post('/v1/rooms', { branchId: school.mainBranch, name: 'Room 101' }).expect(409);
      const bell = await owner
        .post('/v1/bell-schedules', {
          branchId: school.mainBranch,
          name: 'Weekdays',
          days: [1, 2, 3, 4, 5],
        })
        .expect(201);
      ids.schedule = bell.body.id;
      await owner
        .put(`/v1/bell-schedules/${ids.schedule}/periods`, {
          periods: [
            { name: 'Period 1', startsAt: '08:00', endsAt: '08:45' },
            { name: 'Period 2', startsAt: '08:40', endsAt: '09:25' },
          ],
        })
        .expect(400);
      await owner
        .put(`/v1/bell-schedules/${ids.schedule}/periods`, {
          periods: [
            { name: 'Period 2', startsAt: '08:45', endsAt: '09:30' },
            { name: 'Assembly', kind: 'assembly', startsAt: '07:45', endsAt: '08:00' },
            { name: 'Period 1', startsAt: '08:00', endsAt: '08:45' },
            { name: 'Break', kind: 'break', startsAt: '09:30', endsAt: '09:45' },
          ],
        })
        .expect(200);
      const list = await owner.get(`/v1/bell-schedules?branchId=${school.mainBranch}`).expect(200);
      const periods = list.body[0].periods as { name: string; position: number; minutes: number }[];
      expect(periods.map((p) => [p.position, p.name, p.minutes])).toEqual([
        [1, 'Assembly', 15],
        [2, 'Period 1', 45],
        [3, 'Period 2', 45],
        [4, 'Break', 15],
      ]);
    });
  });

  describe('bulk import: 5,000 students with an error report', () => {
    /** Row i (1-based) of the file; ten rows are wrong on purpose. */
    const BAD: Record<number, string> = {
      100: 'full_name',
      200: 'date_of_birth',
      300: 'class / section',
      400: 'admission_no',
      500: 'email',
      600: 'gender',
      700: 'guardian1_phone',
      800: 'admission_no',
      900: 'phone',
      1000: 'guardian1_relationship',
    };
    const csv = () => {
      const lines = [
        'full_name,admission_no,class,section,date_of_birth,gender,email,phone,guardian1_name,guardian1_relationship,guardian1_phone',
      ];
      for (let i = 1; i <= 5000; i++) {
        const pair = Math.floor((i - 1) / 2);
        const cells = [
          i === 100 ? '' : `Student ${i}`,
          i === 400 ? 'P5-399' : i === 800 ? 'MANUAL-1' : `P5-${i}`,
          '6',
          i === 300 ? 'Z' : i % 2 ? 'A' : 'B',
          i === 200 ? '31/02/2014' : '15/06/2014',
          i === 600 ? 'maybe' : i % 3 ? 'F' : 'M',
          i === 500 ? 'not-an-email' : '',
          i === 900 ? 'call me' : '',
          `Parent of pair ${pair}`,
          i === 1000 ? 'uncle' : 'mother',
          i === 700 ? '' : `+91 98${String(pair).padStart(8, '0')}`,
        ];
        lines.push(cells.join(','));
      }
      return Buffer.from(lines.join('\r\n'), 'utf8');
    };

    it('validates without writing anything', async () => {
      // An existing admission number the file collides with (row 800).
      await owner
        .post('/v1/students', { fullName: 'Existing', admissionNo: 'MANUAL-1', groupId: ids.sec6A })
        .expect(201);
      const job = await runImport(
        world,
        owner,
        `entity=students&mode=validate&branchId=${school.mainBranch}`,
        csv(),
        'text/csv',
        'students.csv',
      );
      expect(job.status).toBe('succeeded');
      expect(job.result).toMatchObject({ total: 5000, valid: 4990, imported: 0, failed: 10 });
      const list = await owner.get('/v1/students?q=Student%201').expect(200);
      expect(list.body.total).toBe(0);
    });

    it('imports the valid rows in the background and reports the rest', async () => {
      const started = Date.now();
      const job = await runImport(
        world,
        owner,
        `entity=students&mode=import&branchId=${school.mainBranch}`,
        csv(),
        'text/csv',
        'students.csv',
      );
      const seconds = (Date.now() - started) / 1000;
      expect(job.status).toBe('succeeded');
      expect(job.result).toMatchObject({
        total: 5000,
        imported: 4990,
        failed: 10,
        hasErrorReport: true,
      });
      // Siblings share one parent record: one per pair of rows (each pair has a valid row with a phone).
      expect(job.result.guardiansCreated).toBe(2500);
      expect(seconds).toBeLessThan(120);
      ids.importJob = job.id;

      const failedRows = [...new Set(job.result.errors.map((e) => e.row))].sort((a, b) => a - b);
      expect(failedRows).toEqual(Object.keys(BAD).map((i) => Number(i) + 1));
      for (const e of job.result.errors) expect(e.column).toBe(BAD[e.row - 1]);

      const link = await owner.get(`/v1/imports/${job.id}/errors`).expect(200);
      const report = await download(world, link.body.url).expect(200);
      const lines = (report.body as Buffer).toString('utf8').trim().split(/\r\n/);
      expect(lines[0]).toBe('row,column,value,message');
      expect(lines).toHaveLength(11);
      expect(lines.find((l) => l.startsWith('401,'))).toContain('Same admission number as row 400');
      expect(lines.find((l) => l.startsWith('801,'))).toContain('already exists');

      const all = await owner.get(`/v1/students?groupId=${ids.class6}&limit=1`).expect(200);
      expect(all.body.total).toBe(4991);
      const a = await owner.get(`/v1/students?groupId=${ids.sec6A}&limit=200`).expect(200);
      expect(new Set(a.body.students.map((s: { group: string }) => s.group))).toEqual(
        new Set(['Class 6 Section A']),
      );
    }, 300_000);

    it('a re-run reports the already imported rows as duplicates', async () => {
      const job = await runImport(
        world,
        owner,
        `entity=students&mode=validate&branchId=${school.mainBranch}`,
        csv(),
        'text/csv',
        'students.csv',
      );
      expect(job.result.valid).toBe(0);
      expect(job.result.errors[0]!.message).toContain('already exists');
    }, 120_000);

    it('reads .xlsx, imports staff with subjects, and refuses files it cannot read', async () => {
      const xlsx = writeXlsx([
        ['Name', 'Employee No', 'Designation', 'Subjects', 'Joining date', 'Email'],
        [
          'Meera Iyer',
          'E-001',
          'Maths teacher',
          'Mathematics',
          '2020-06-01',
          'meera@p5school.test',
        ],
        ['Ravi Kumar', 'E-002', 'Science teacher', 'Physics', '01/07/2021', ''],
      ]);
      const job = await runImport(
        world,
        owner,
        `entity=staff&mode=import&branchId=${school.mainBranch}`,
        xlsx,
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'staff.xlsx',
      );
      expect(job.result).toMatchObject({ total: 2, imported: 1, failed: 1 });
      expect(job.result.errors[0]).toMatchObject({ row: 3, column: 'subjects', value: 'Physics' });
      const staff = await owner.get('/v1/staff?q=meera').expect(200);
      ids.staffId = staff.body[0].id;
      const meera = await owner.get(`/v1/staff/${ids.staffId}`).expect(200);
      expect(meera.body).toMatchObject({ employeeNo: 'E-001', joinedOn: '2020-06-01' });
      expect(meera.body.subjects.map((s: { name: string }) => s.name)).toEqual(['Mathematics']);

      await owner
        .upload(
          '/v1/imports?entity=students',
          Buffer.from([0xd0, 0xcf, 0x11, 0xe0]),
          'application/vnd.ms-excel',
          'old.xls',
        )
        .expect(400);
      const broken = await runImport(
        world,
        owner,
        'entity=students',
        Buffer.from([0x50, 0x4b, 3, 4, 0]),
        'application/zip',
        'x.xlsx',
      );
      expect(broken.status).toBe('failed');
      expect(broken.error).toContain('xlsx');
    });

    it('offers a template with the organisation’s own level names', async () => {
      const res = await owner.get('/v1/imports/template?entity=students').expect(200);
      expect(res.text.split('\r\n')[0]).toContain('full_name,admission_no,branch,class,section');
      const us = await ownerUs.get('/v1/imports/template?entity=students').expect(200);
      expect(us.text).toContain(',course,batch,');
    });
  });

  describe('student records', () => {
    it('shows parents, siblings who share them, and audits reading medical notes', async () => {
      const list = await owner.get('/v1/students?q=Student%2011&limit=200').expect(200);
      const s11 = list.body.students.find((s: { fullName: string }) => s.fullName === 'Student 11');
      const list12 = await owner.get('/v1/students?q=Student%2012&limit=200').expect(200);
      const s12 = list12.body.students.find(
        (s: { fullName: string }) => s.fullName === 'Student 12',
      );
      Object.assign(ids, { studentId: s11.id, siblingId: s12.id });
      await owner
        .patch(`/v1/students/${s11.id}`, { medicalNotes: 'Peanut allergy', bloodGroup: 'B+' })
        .expect(200);
      const p = await owner.get(`/v1/students/${s11.id}`).expect(200);
      expect(p.body).toMatchObject({
        group: 'Class 6 Section A',
        medicalNotes: 'Peanut allergy',
        dateOfBirth: '2014-06-15',
      });
      expect(p.body.guardians).toHaveLength(1);
      ids.guardianId = p.body.guardians[0].id;
      expect(p.body.siblings).toEqual([
        { id: s12.id, fullName: 'Student 12', group: 'Class 6 Section B', via: ['guardian'] },
      ]);
      expect(p.body.enrolments).toEqual([
        expect.objectContaining({ year: '2026-27', group: 'Class 6 Section A', status: 'active' }),
      ]);
      const audit = await owner.get('/v1/audit-log?limit=50').expect(200);
      const actions = JSON.stringify(audit.body);
      expect(actions).toContain('student.medical_viewed');
      expect(actions).not.toContain('Peanut allergy');
    });

    it('limits a class teacher to their own section', async () => {
      await owner
        .post('/v1/members', {
          identifier: 'ct6a@p5school.test',
          displayName: 'Class teacher 6A',
          assignments: [
            { roleId: school.roleIds.class_teacher, scope: { type: 'group', groupId: ids.sec6A } },
          ],
        })
        .expect(201);
      const ct = api(
        world,
        'in',
        await regionSession(world, await otpLogin(world, 'ct6a@p5school.test'), 'in'),
        school.tenantId,
      );
      const mine = await ct.get('/v1/students?limit=200').expect(200);
      expect(mine.body.total).toBe(2501);
      expect(new Set(mine.body.students.map((s: { group: string }) => s.group))).toEqual(
        new Set(['Class 6 Section A']),
      );
      await ct.get(`/v1/students/${ids.studentId}`).expect(200);
      await ct.get(`/v1/students/${ids.siblingId}`).expect(403);
      await ct.patch(`/v1/students/${ids.studentId}`, { groupId: ids.sec6B }).expect(403);
    });

    it('keeps documents behind 5-minute links, checked by content', async () => {
      await owner
        .upload(
          `/v1/students/${ids.studentId}/documents?category=birth_certificate`,
          PDF,
          'application/pdf',
          'birth.pdf',
        )
        .expect(201)
        .then((r) => (ids.documentId = r.body.id));
      await owner
        .upload(
          `/v1/students/${ids.studentId}/documents?category=photo`,
          PNG,
          'image/jpeg',
          'photo.jpg',
        )
        .expect(400);
      await owner
        .upload(
          `/v1/students/${ids.studentId}/documents?category=other`,
          Buffer.from('MZ\x90\x00'),
          'application/pdf',
          'x.pdf',
        )
        .expect(400);
      const link = await owner.get(`/v1/documents/${ids.documentId}/url`).expect(200);
      const file = await download(world, link.body.url).expect(200);
      expect((file.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
      await ownerOther.get(`/v1/documents/${ids.documentId}/url`).expect(404);
      await ownerOther.as(school.tenantId).get(`/v1/documents/${ids.documentId}/url`).expect(404);
    });

    it('promotes at year end and keeps the history', async () => {
      const next = await owner
        .post('/v1/academic-years', {
          name: '2027-28',
          startsOn: '2027-04-01',
          endsOn: '2028-03-31',
        })
        .expect(201);
      const c7 = await owner
        .post('/v1/groups', { branchId: school.mainBranch, kind: 'class', name: '7' })
        .expect(201);
      const s7A = await owner
        .post('/v1/groups', {
          branchId: school.mainBranch,
          parentId: c7.body.id,
          kind: 'section',
          name: 'A',
        })
        .expect(201);
      const list = await owner.get('/v1/students?q=Student%2013&limit=200').expect(200);
      const s13 = list.body.students.find((s: { fullName: string }) => s.fullName === 'Student 13');
      const res = await owner
        .post('/v1/students/promote', {
          fromAcademicYearId: ids.year,
          toAcademicYearId: next.body.id,
          toGroupId: s7A.body.id,
          students: [
            { studentId: ids.studentId, outcome: 'promoted' },
            { studentId: s13.id, outcome: 'repeated' },
          ],
        })
        .expect(201);
      expect(res.body).toEqual({ promoted: 1, repeated: 1, left: 0, graduated: 0 });
      const p = await owner.get(`/v1/students/${ids.studentId}`).expect(200);
      expect(p.body.group).toBe('Class 7 Section A');
      expect(
        p.body.enrolments.map((e: { year: string; group: string; status: string }) => [
          e.year,
          e.group,
          e.status,
        ]),
      ).toEqual([
        ['2027-28', 'Class 7 Section A', 'active'],
        ['2026-27', 'Class 6 Section A', 'promoted'],
      ]);
      const r = await owner.get(`/v1/students/${s13.id}`).expect(200);
      expect(r.body.group).toBe('Class 6 Section A');
      await owner
        .post('/v1/students/promote', {
          fromAcademicYearId: ids.year,
          toAcademicYearId: next.body.id,
          toGroupId: s7A.body.id,
          students: [{ studentId: ids.studentId, outcome: 'promoted' }],
        })
        .expect(409);
    });
  });

  describe('admissions pipeline', () => {
    it('moves an enquiry through visit, test and offer to admitted, creating the student', async () => {
      const e = await owner
        .post('/v1/admissions', {
          branchId: school.mainBranch,
          groupId: ids.sec6B,
          childName: 'Kavya Nair',
          dateOfBirth: '2014-11-02',
          guardianName: 'Lakshmi Nair',
          guardianPhone: '+91 9811122233',
          relationship: 'mother',
          source: 'website',
        })
        .expect(201);
      ids.enquiryId = e.body.id;
      expect(e.body.number).toBe(1);
      await owner.post(`/v1/admissions/${e.body.id}/stage`, { stage: 'admitted' }).expect(409);
      for (const stage of ['visit', 'test', 'offer'])
        await owner.post(`/v1/admissions/${e.body.id}/stage`, { stage }).expect(201);
      await owner.patch(`/v1/admissions/${e.body.id}`, { testScore: 87.5 }).expect(200);
      const done = await owner
        .post(`/v1/admissions/${e.body.id}/stage`, { stage: 'admitted', note: 'Fees paid' })
        .expect(201);
      const s = await owner.get(`/v1/students/${done.body.studentId}`).expect(200);
      expect(s.body).toMatchObject({
        fullName: 'Kavya Nair',
        group: 'Class 6 Section B',
        dateOfBirth: '2014-11-02',
      });
      expect(s.body.guardians[0]).toMatchObject({
        fullName: 'Lakshmi Nair',
        relationship: 'mother',
        isPrimary: true,
      });
      const view = await owner.get(`/v1/admissions/${e.body.id}`).expect(200);
      expect(view.body.events.map((x: { to: string }) => x.to)).toEqual([
        'enquiry',
        'visit',
        'test',
        'offer',
        'admitted',
      ]);
      expect(view.body.testScore).toBe(87.5);
      await owner.post(`/v1/admissions/${e.body.id}/stage`, { stage: 'withdrawn' }).expect(409);
      const board = await owner.get('/v1/admissions').expect(200);
      expect(board.body.counts).toEqual({ admitted: 1 });
    });
  });

  describe('certificates from templates', () => {
    it('issues a bonafide certificate with the student’s details, escaped and numbered', async () => {
      const templates = await owner.get('/v1/certificate-templates').expect(200);
      expect(templates.body.map((t: { kind: string }) => t.kind).sort()).toEqual([
        'bonafide',
        'id_card',
        'transfer_certificate',
      ]);
      const bonafide = templates.body.find((t: { kind: string }) => t.kind === 'bonafide');
      ids.templateId = bonafide.id;
      const c = await owner
        .post(`/v1/students/${ids.studentId}/certificates`, {
          templateId: bonafide.id,
          reason: 'a passport application',
        })
        .expect(201);
      expect(c.body.serial).toBe('BC-0001');
      ids.certificateId = c.body.id;
      const view = await owner.get(`/v1/certificates/${c.body.id}`).expect(200);
      const text = JSON.stringify(view.body.blocks);
      expect(text).toContain('Student 11');
      expect(text).toContain('Class 7 Section A');
      expect(text).toContain('15 June 2014');
      expect(text).toContain('a passport application');
      await owner
        .post('/v1/certificate-templates', {
          kind: 'custom',
          name: 'Bad',
          title: 'Bad',
          body: '{{student.password}}',
        })
        .expect(400);
    });

    it('issues one transfer certificate per student, which records that they left', async () => {
      const templates = await owner.get('/v1/certificate-templates').expect(200);
      const tc = templates.body.find((t: { kind: string }) => t.kind === 'transfer_certificate');
      await owner
        .post(`/v1/students/${ids.siblingId}/certificates`, { templateId: tc.id })
        .expect(400);
      await owner
        .post(`/v1/students/${ids.siblingId}/certificates`, {
          templateId: tc.id,
          reason: 'Family moved',
          leavingDate: '2026-12-20',
        })
        .expect(201);
      await owner
        .post(`/v1/students/${ids.siblingId}/certificates`, { templateId: tc.id, reason: 'Again' })
        .expect(409);
      const s = await owner.get(`/v1/students/${ids.siblingId}`).expect(200);
      expect(s.body).toMatchObject({
        status: 'transferred',
        leftOn: '2026-12-20',
        leavingReason: 'Family moved',
      });
      expect(s.body.enrolments[0].status).toBe('transferred');
      await owner
        .post(`/v1/certificates/${ids.certificateId}/revoke`, { reason: 'Issued in error' })
        .expect(201);
      const v = await owner.get(`/v1/certificates/${ids.certificateId}`).expect(200);
      expect(v.body.revokeReason).toBe('Issued in error');
    });
  });

  describe('consent (Q10)', () => {
    it('a parent invited from their record answers for their children; staff record paper consent', async () => {
      await owner
        .post(`/v1/guardians/${ids.guardianId}/invite`, { identifier: 'parent11@p5school.test' })
        .expect(201);
      const parent = api(
        world,
        'in',
        await regionSession(world, await otpLogin(world, 'parent11@p5school.test'), 'in'),
        school.tenantId,
      );

      // The parent sees their own children only (Student 12 has left, so is not asked).
      const kids = await parent.get('/v1/students?status=all').expect(200);
      expect(kids.body.students.map((s: { fullName: string }) => s.fullName).sort()).toEqual([
        'Student 11',
        'Student 12',
      ]);
      const mine = await parent.get('/v1/consent/mine').expect(200);
      expect(mine.body.students.map((s: { fullName: string }) => s.fullName)).toEqual([
        'Student 11',
      ]);
      const photos = mine.body.students[0].purposes.find(
        (p: { key: string }) => p.key === 'photos_publications',
      );
      ids.purposeId = photos.id;
      expect(photos.status).toBe('pending');

      await parent
        .post('/v1/consent/mine', {
          studentId: ids.studentId,
          purposeId: photos.id,
          status: 'given',
        })
        .expect(201);
      await parent
        .post('/v1/consent/mine', {
          studentId: school.classmate,
          purposeId: photos.id,
          status: 'given',
        })
        .expect(404);
      const state = await owner.get(`/v1/students/${ids.studentId}/consents`).expect(200);
      expect(state.body.purposes.find((p: { id: string }) => p.id === photos.id)).toMatchObject({
        status: 'given',
        method: 'online',
        givenBy: 'Parent of pair 5',
      });

      // New wording: the earlier answer is to an older version.
      await owner
        .patch(`/v1/consent/purposes/${photos.id}`, { description: 'Updated wording.' })
        .expect(200);
      const after = await owner.get(`/v1/students/${ids.studentId}/consents`).expect(200);
      expect(after.body.purposes.find((p: { id: string }) => p.id === photos.id)).toMatchObject({
        outdated: true,
        version: 2,
      });

      await parent
        .post('/v1/consent/mine', {
          studentId: ids.studentId,
          purposeId: photos.id,
          status: 'withdrawn',
        })
        .expect(201);
      await parent
        .post('/v1/consent/mine', {
          studentId: ids.studentId,
          purposeId: photos.id,
          status: 'withdrawn',
        })
        .expect(409);
      await owner
        .post(`/v1/students/${ids.studentId}/consents`, {
          purposeId: photos.id,
          status: 'given',
          givenByName: 'Parent of pair 5',
          relationship: 'mother',
          method: 'paper',
          evidenceDocumentId: ids.documentId,
        })
        .expect(201);
      const history = await owner.get(`/v1/students/${ids.studentId}/consents`).expect(200);
      expect(
        history.body.history.map(
          (h: { status: string; method: string }) => `${h.status}:${h.method}`,
        ),
      ).toEqual(['given:paper', 'withdrawn:online', 'given:online']);
      // The parent cannot record paper consent or change purposes.
      await parent.post(`/v1/students/${ids.studentId}/consents`, {}).expect(403);
    });

    it('keeps consent records append-only for the application role', async () => {
      await expect(
        world.regions.in.asSystem(school.tenantId, (trx) =>
          trx.updateTable('app.consent_record').set({ status: 'given' }).execute(),
        ),
      ).rejects.toThrow(/permission denied/);
    });
  });

  describe('isolation', () => {
    it("never shows one school's people to another", async () => {
      for (const path of [
        `/v1/students/${ids.studentId}`,
        `/v1/guardians/${ids.guardianId}`,
        `/v1/staff/${ids.staffId}`,
        `/v1/admissions/${ids.enquiryId}`,
        `/v1/certificates/${ids.certificateId}`,
        `/v1/imports/${ids.importJob}`,
        `/v1/students/${ids.studentId}/consents`,
      ]) {
        await ownerOther.get(path).expect(404);
        await ownerOther.as(school.tenantId).get(path).expect(404);
      }
      const theirs = await ownerOther.get('/v1/students?limit=200').expect(200);
      expect(theirs.body.total).toBe(3);
      const s = await ownerOther.get('/v1/structure').expect(200);
      expect(JSON.stringify(s.body)).not.toContain(ids.sec6A);
    });
  });
});

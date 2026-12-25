import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ObjectStorage, STORAGE } from '../../../apps/api/src/infra/storage';
import { TenantResolver } from '../../../apps/api/src/tenancy/tenant-resolver.service';
import {
  api,
  mfaSession,
  otpLogin,
  regionSession,
  type SchoolFixture,
  seedSchool,
  startWorld,
  type World,
} from '../src/harness';

type Client = ReturnType<typeof api>;

const TZ = 'Asia/Kolkata';
const todayIn = (tz: string) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
const addDays = (d: string, n: number) =>
  new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

interface Sheet {
  componentId: string;
  groupId: string;
  status: string;
}

/**
 * Phase 7 (ADR 0009): versioned grading schemes, assessments and the exam schedule,
 * marks through Flow 5 (enter, moderate, approve, lock, audited post-lock edits),
 * result computation and report cards as background jobs, sign-off, fee-dues holds,
 * publishing, analytics, online tests, and a 5,000-student school.
 */
describe('Phase 7: assessment, grading and results', () => {
  let world: World;
  let school: SchoolFixture;
  let owner: Client;
  let meera: Client; // subject teacher, 8A maths
  let sunil: Client; // subject teacher, 8B maths
  let ravi: Client; // class teacher, 8A
  let hema: Client; // HOD of science
  let sana: Client; // subject teacher, 8A science
  let priya: Client; // principal, main branch
  let parent: Client;
  let child: Client; // the student's own account
  const today = todayIn(TZ);
  const ids = {} as Record<
    | 'year'
    | 'term'
    | 'dept'
    | 'science'
    | 'scheme'
    | 'v1'
    | 'pt'
    | 'hy'
    | 'ptMaths'
    | 'ptSci'
    | 'hyMaths'
    | 'hySci'
    | 'set'
    | 'quizPaper'
    | 'q1'
    | 'q2'
    | 'q3'
    | 'test',
    string
  >;

  const settle = () => world.regions.in.jobs.idle();
  const audits = (action: string) =>
    world.regions.in.asSystem(school.tenantId, (trx) =>
      trx
        .selectFrom('app.audit_log')
        .select(['action', 'metadata', 'actor_user_id'])
        .where('action', '=', action)
        .orderBy('seq')
        .execute(),
    );

  async function staffMember(
    name: string,
    email: string,
    roleKey: string,
    scope: object,
    mfa = false,
  ) {
    const staffId = (
      await owner
        .post('/v1/staff', {
          fullName: name,
          email,
          branchId: school.mainBranch,
          subjectIds: [school.maths],
        })
        .expect(201)
    ).body.id as string;
    await owner
      .post(`/v1/staff/${staffId}/invite`, {
        roleId: school.roleIds[roleKey],
        scope,
        identifier: email,
      })
      .expect(201);
    const token = mfa
      ? (await mfaSession(world, email, 'in')).token
      : await regionSession(world, await otpLogin(world, email), 'in');
    return api(world, 'in', token, school.tenantId);
  }

  const marks = (componentId: string, entries: [string, number | null, string?][]) => ({
    componentId,
    groupId: school.section8A,
    marks: entries.map(([studentId, score, status]) => ({
      studentId,
      score,
      status: status ?? 'scored',
    })),
  });

  beforeAll(async () => {
    world = await startWorld();
    school = await seedSchool(world.regions.in, 'p7school', 'owner@p7school.test');
    owner = api(
      world,
      'in',
      (await mfaSession(world, school.ownerEmail, 'in')).token,
      school.tenantId,
    );
    const year = await owner
      .post('/v1/academic-years', {
        name: 'This year',
        startsOn: addDays(today, -200),
        endsOn: addDays(today, 200),
        isCurrent: true,
      })
      .expect(201);
    ids.year = year.body.id;
    ids.term = (
      await owner
        .post('/v1/terms', {
          academicYearId: ids.year,
          name: 'Term 1',
          startsOn: addDays(today, -60),
          endsOn: addDays(today, 60),
        })
        .expect(201)
    ).body.id;
    ids.dept = (
      await owner
        .post('/v1/departments', { branchId: school.mainBranch, name: 'Science' })
        .expect(201)
    ).body.id;
    ids.science = (
      await owner.post('/v1/subjects', { name: 'Science', departmentId: ids.dept }).expect(201)
    ).body.id;

    meera = await staffMember('Meera Iyer', 'meera@p7school.test', 'subject_teacher', {
      type: 'subject_in_group',
      groupId: school.section8A,
      subjectId: school.maths,
    });
    sunil = await staffMember('Sunil Das', 'sunil@p7school.test', 'subject_teacher', {
      type: 'subject_in_group',
      groupId: school.section8B,
      subjectId: school.maths,
    });
    ravi = await staffMember('Ravi Kumar', 'ravi@p7school.test', 'class_teacher', {
      type: 'group',
      groupId: school.section8A,
    });
    sana = await staffMember('Sana Khan', 'sana@p7school.test', 'subject_teacher', {
      type: 'subject_in_group',
      groupId: school.section8A,
      subjectId: ids.science,
    });
    hema = await staffMember('Hema Nair', 'hema@p7school.test', 'hod', {
      type: 'department',
      departmentId: ids.dept,
    });
    priya = await staffMember(
      'Priya Menon',
      'priya@p7school.test',
      'principal',
      { type: 'branch', branchId: school.mainBranch },
      true,
    );

    await owner
      .post(`/v1/students/${school.child}/guardians`, {
        guardian: { fullName: 'Asha Rao', email: 'asha@p7school.test' },
        relationship: 'mother',
      })
      .expect(201);
    const s = await owner.get(`/v1/students/${school.child}`).expect(200);
    await owner
      .post(`/v1/guardians/${s.body.guardians[0].id}/invite`, { identifier: 'asha@p7school.test' })
      .expect(201);
    parent = api(
      world,
      'in',
      await regionSession(world, await otpLogin(world, 'asha@p7school.test'), 'in'),
      school.tenantId,
    );
    await owner
      .post(`/v1/students/${school.child}/invite`, { identifier: 'aarav@p7school.test' })
      .expect(201);
    child = api(
      world,
      'in',
      await regionSession(world, await otpLogin(world, 'aarav@p7school.test'), 'in'),
      school.tenantId,
    );
  });
  afterAll(async () => world?.close());

  describe('grading schemes', () => {
    it('ships the board templates and copies one into version 1', async () => {
      const t = await owner.get('/v1/grading/templates').expect(200);
      expect(t.body.templates.map((x: { key: string }) => x.key)).toEqual([
        'cbse',
        'icse',
        'state_board',
        'us_letter',
        'us_ca_standards',
        'college_cgpa',
      ]);
      const s = await owner
        .post('/v1/grading/schemes', { name: 'CBSE middle school', templateKey: 'cbse' })
        .expect(201);
      expect(s.body.version).toBe(1);
      ids.scheme = s.body.id;
      ids.v1 = s.body.versionId;
      await owner
        .post('/v1/grading/schemes', { name: 'CBSE middle school', templateKey: 'icse' })
        .expect(409);
    });

    it('refuses rules that do not make sense, listing each problem', async () => {
      const bad = await owner
        .post('/v1/grading/schemes', {
          name: 'Broken',
          rules: {
            basis: 'percentage',
            bands: [
              { min: 50, grade: 'P', points: null },
              { min: 60, grade: 'D', points: null },
            ],
            passPercent: 40,
            aggregate: 'gpa',
            decimals: 2,
          },
        })
        .expect(400);
      expect(bad.body.error.code).toBe('invalid_rules');
      expect(bad.body.error.details.problems).toEqual(
        expect.arrayContaining([
          'band 2: bands must go from highest to lowest',
          'the last band must start at 0',
        ]),
      );
    });

    it('lets only grading.manage holders change schemes', async () => {
      await priya.post('/v1/grading/schemes', { name: 'Mine', templateKey: 'icse' }).expect(403);
      const list = await meera.get('/v1/grading/schemes').expect(200);
      expect(list.body.schemes).toHaveLength(1);
    });
  });

  describe('assessments and the exam schedule', () => {
    it('creates assessments with papers for the class', async () => {
      const pt = await owner
        .post('/v1/assessments', {
          groupId: school.class8,
          termId: ids.term,
          name: 'Periodic Test 1',
          kind: 'unit_test',
          startsOn: addDays(today, -10),
          lockOn: addDays(today, 30),
        })
        .expect(201);
      ids.pt = pt.body.id;
      const hy = await owner
        .post('/v1/assessments', {
          groupId: school.class8,
          termId: ids.term,
          name: 'Half-yearly',
          kind: 'exam',
          startsOn: addDays(today, -5),
          endsOn: addDays(today, 5),
          lockOn: addDays(today, 30),
        })
        .expect(201);
      ids.hy = hy.body.id;
      const add = async (a: string, subjectId: string, maxMarks: number, examDate?: string) =>
        (
          await owner
            .post(`/v1/assessments/${a}/components`, { subjectId, maxMarks, examDate })
            .expect(201)
        ).body;
      ids.ptMaths = (await add(ids.pt, school.maths, 20)).id;
      ids.ptSci = (await add(ids.pt, ids.science, 20)).id;
      const hyMaths = await add(ids.hy, school.maths, 80, addDays(today, -4));
      ids.hyMaths = hyMaths.id;
      expect(hyMaths).toMatchObject({ subjectName: 'Mathematics', maxMarks: 80, name: 'Theory' });
      ids.hySci = (await add(ids.hy, ids.science, 80, addDays(today, -3))).id;
      const dup = await owner
        .post(`/v1/assessments/${ids.hy}/components`, { subjectId: school.maths, maxMarks: 50 })
        .expect(409);
      expect(dup.body.error.code).toBe('component_exists');
      await owner
        .post(`/v1/assessments/${ids.hy}/components`, {
          subjectId: school.maths,
          name: 'Oral',
          maxMarks: 10,
          examDate: addDays(today, 40),
        })
        .expect(400);
    });

    it('shows the schedule to students and parents, and lets only managers set it', async () => {
      for (const c of [child, parent]) {
        const r = await c.get('/v1/assessments').expect(200);
        expect(r.body.assessments.map((a: { name: string }) => a.name)).toEqual([
          'Periodic Test 1',
          'Half-yearly',
        ]);
        expect(
          r.body.assessments[1].components.map((x: { subjectName: string }) => x.subjectName),
        ).toEqual(['Mathematics', 'Science']);
      }
      await meera
        .post('/v1/assessments', {
          groupId: school.class8,
          name: 'Mine',
          kind: 'class_test',
          startsOn: today,
        })
        .expect(403);
    });
  });

  describe('marks: Flow 5', () => {
    it('shows each teacher only their own sheets', async () => {
      const mine = await meera.get('/v1/marks/sheets').expect(200);
      expect(
        mine.body.sheets.map((s: Sheet & { subjectName: string }) => [s.componentId, s.groupId]),
      ).toEqual([
        [ids.ptMaths, school.section8A],
        [ids.hyMaths, school.section8A],
      ]);
      expect((await sunil.get('/v1/marks/sheets').expect(200)).body.sheets).toEqual([]);
      const hod = await hema.get('/v1/marks/sheets').expect(200);
      expect(hod.body.sheets.map((s: Sheet) => s.componentId).sort()).toEqual(
        [ids.ptSci, ids.hySci].sort(),
      );
      await sunil
        .get(`/v1/marks/sheet?componentId=${ids.ptMaths}&groupId=${school.section8A}`)
        .expect(403);
      await hema
        .get(`/v1/marks/sheet?componentId=${ids.ptMaths}&groupId=${school.section8A}`)
        .expect(403);
    });

    it('checks scores against the paper and the group', async () => {
      const over = await meera
        .put('/v1/marks/sheet', marks(ids.ptMaths, [[school.child, 25]]))
        .expect(400);
      expect(over.body.error.code).toBe('score_out_of_range');
      const north = await meera
        .put('/v1/marks/sheet', marks(ids.ptMaths, [[school.northStudent, 5]]))
        .expect(400);
      expect(north.body.error.code).toBe('student_not_in_group');
      await sunil.put('/v1/marks/sheet', marks(ids.ptMaths, [[school.child, 5]])).expect(403);
    });

    it('lets the teacher enter and submit once every student has a mark', async () => {
      const saved = await meera
        .put('/v1/marks/sheet', marks(ids.ptMaths, [[school.child, 15]]))
        .expect(200);
      expect(saved.body).toMatchObject({ mode: 'entry', changed: 1 });
      const early = await meera
        .post('/v1/marks/sheet/submit', { componentId: ids.ptMaths, groupId: school.section8A })
        .expect(409);
      expect(early.body.error).toMatchObject({ code: 'marks_missing' });
      expect(early.body.error.details.students).toEqual([
        { id: school.classmate, name: 'Diya (classmate)' },
      ]);
      await meera
        .put('/v1/marks/sheet', marks(ids.ptMaths, [[school.classmate, null, 'absent']]))
        .expect(200);
      const sub = await meera
        .post('/v1/marks/sheet/submit', { componentId: ids.ptMaths, groupId: school.section8A })
        .expect(201);
      expect(sub.body.sheet.status).toBe('submitted');
      const late = await meera
        .put('/v1/marks/sheet', marks(ids.ptMaths, [[school.child, 16]]))
        .expect(409);
      expect(late.body.error.code).toBe('sheet_submitted');
      // Moderation is for the HOD of the subject's department, or the Principal: not the teacher.
      await meera
        .post('/v1/marks/sheet/approve', { componentId: ids.ptMaths, groupId: school.section8A })
        .expect(403);
    });

    it('audits moderation, then the Principal approves and the sheet locks', async () => {
      const mod = await priya
        .put('/v1/marks/sheet', marks(ids.ptMaths, [[school.classmate, 10]]))
        .expect(200);
      expect(mod.body.mode).toBe('moderation');
      const [a] = await audits('marks.moderated');
      expect(a!.metadata).toMatchObject({
        changes: [
          {
            studentId: school.classmate,
            from: { score: null, status: 'absent' },
            to: { score: 10, status: 'scored' },
          },
        ],
      });
      const back = await priya
        .post('/v1/marks/sheet/return', { componentId: ids.ptMaths, groupId: school.section8A })
        .expect(400);
      expect(back.body.error.code).toBe('note_required');
      const ok = await priya
        .post('/v1/marks/sheet/approve', { componentId: ids.ptMaths, groupId: school.section8A })
        .expect(201);
      expect(ok.body).toMatchObject({ locked: true, sheet: { status: 'approved' } });
      const locked = await meera
        .put('/v1/marks/sheet', marks(ids.ptMaths, [[school.child, 16]]))
        .expect(409);
      expect(locked.body.error.code).toBe('locked');
    });

    it('audits every change after lock with the old and new mark and a reason', async () => {
      const noReason = await priya
        .put('/v1/marks/sheet', marks(ids.ptMaths, [[school.child, 16]]))
        .expect(400);
      expect(noReason.body.error.code).toBe('reason_required');
      await priya
        .put('/v1/marks/sheet', {
          ...marks(ids.ptMaths, [[school.child, 16]]),
          reason: 'Re-totalled',
        })
        .expect(200);
      await priya
        .put('/v1/marks/sheet', {
          ...marks(ids.ptMaths, [[school.child, 15]]),
          reason: 'Re-totalling was wrong',
        })
        .expect(200);
      const log = await audits('marks.changed_after_lock');
      expect(log.map((l) => l.metadata)).toEqual([
        expect.objectContaining({
          reason: 'Re-totalled',
          changes: [
            {
              studentId: school.child,
              from: { score: 15, status: 'scored' },
              to: { score: 16, status: 'scored' },
            },
          ],
        }),
        expect.objectContaining({
          reason: 'Re-totalling was wrong',
          changes: [
            {
              studentId: school.child,
              from: { score: 16, status: 'scored' },
              to: { score: 15, status: 'scored' },
            },
          ],
        }),
      ]);
    });

    it('locks on the lock date too, before approval', async () => {
      const ct = await owner
        .post('/v1/assessments', {
          groupId: school.section8A,
          name: 'Class test',
          kind: 'class_test',
          startsOn: addDays(today, -3),
          lockOn: addDays(today, -1),
        })
        .expect(201);
      expect(ct.body.locked).toBe(true);
      const c = await owner
        .post(`/v1/assessments/${ct.body.id}/components`, { subjectId: school.maths, maxMarks: 10 })
        .expect(201);
      const r = await meera
        .put('/v1/marks/sheet', marks(c.body.id, [[school.child, 7]]))
        .expect(409);
      expect(r.body.error.code).toBe('locked');
      await owner.delete(`/v1/assessments/${ct.body.id}`).expect(200);
    });

    it('moderates science through the HOD, and approves every sheet', async () => {
      // The science teacher enters; the HOD moderates; the Principal approves.
      const enter = async (componentId: string, entries: [string, number][]) => {
        await sana.put('/v1/marks/sheet', marks(componentId, entries)).expect(200);
        await sana
          .post('/v1/marks/sheet/submit', { componentId, groupId: school.section8A })
          .expect(201);
      };
      await enter(ids.ptSci, [
        [school.child, 18],
        [school.classmate, 6],
      ]);
      await enter(ids.hySci, [
        [school.child, 75],
        [school.classmate, 20],
      ]);
      await meera
        .put(
          '/v1/marks/sheet',
          marks(ids.hyMaths, [
            [school.child, 72],
            [school.classmate, 40],
          ]),
        )
        .expect(200);
      await meera
        .post('/v1/marks/sheet/submit', { componentId: ids.hyMaths, groupId: school.section8A })
        .expect(201);

      const m = await hema
        .put('/v1/marks/sheet', marks(ids.hySci, [[school.child, 76]]))
        .expect(200);
      expect(m.body.mode).toBe('moderation');
      for (const c of [ids.ptSci, ids.hySci])
        await hema
          .post('/v1/marks/sheet/moderate', { componentId: c, groupId: school.section8A })
          .expect(201);
      // The HOD cannot approve: that is the Principal's.
      await hema
        .post('/v1/marks/sheet/approve', { componentId: ids.hySci, groupId: school.section8A })
        .expect(403);
      for (const c of [ids.ptSci, ids.hySci, ids.hyMaths])
        await priya
          .post('/v1/marks/sheet/approve', { componentId: c, groupId: school.section8A })
          .expect(201);
      const all = await priya.get(`/v1/marks/sheets?assessmentId=${ids.hy}`).expect(200);
      expect(all.body.sheets.map((s: Sheet) => s.status)).toEqual(['approved', 'approved']);
    });
  });

  describe('results', () => {
    it('computes results in the background from weighted assessments', async () => {
      const set = await owner
        .post('/v1/results/sets', {
          groupId: school.class8,
          termId: ids.term,
          name: 'Term 1 result',
          schemeVersionId: ids.v1,
          rankScope: 'class',
          showPercentile: true,
          assessments: [
            { assessmentId: ids.pt, weight: 20 },
            { assessmentId: ids.hy, weight: 80 },
          ],
        })
        .expect(201);
      ids.set = set.body.id;
      expect(set.body.blockers).toEqual(expect.arrayContaining(['not_computed']));
      await meera.post(`/v1/results/sets/${ids.set}/compute`).expect(403);
      const job = await owner.post(`/v1/results/sets/${ids.set}/compute`).expect(202);
      expect(job.body.status).toBe('computing');
      await settle();
      const done = await owner.get(`/v1/results/sets/${ids.set}`).expect(200);
      expect(done.body).toMatchObject({
        status: 'computed',
        revision: 1,
        stale: false,
        outcomes: { pass: 1, fail: 1 },
      });
      expect(done.body.job).toMatchObject({ kind: 'results_compute', status: 'succeeded' });

      const rows = await owner.get(`/v1/results/sets/${ids.set}/rows`).expect(200);
      const byId = new Map(rows.body.rows.map((r: { studentId: string }) => [r.studentId, r]));
      // Maths: 0.2 x 75% + 0.8 x 90% = 87 (A2). Science: 0.2 x 90% + 0.8 x 95% = 94 (A1).
      expect(byId.get(school.child)).toMatchObject({
        percentage: 90.5,
        grade: 'A2',
        outcome: 'pass',
        rank: 1,
        percentile: 75,
      });
      const subjects = (
        byId.get(school.child) as {
          subjects: { subjectId: string; percent: number; grade: string }[];
        }
      ).subjects;
      expect(subjects.find((x) => x.subjectId === school.maths)).toMatchObject({
        percent: 87,
        grade: 'A2',
      });
      expect(subjects.find((x) => x.subjectId === ids.science)).toMatchObject({
        percent: 94,
        grade: 'A1',
      });
      // Science 0.2 x 30% + 0.8 x 25% = 26: below 33, so the year is a fail.
      expect(byId.get(school.classmate)).toMatchObject({
        grade: 'D',
        outcome: 'fail',
        rank: 2,
        percentile: 25,
      });
    });

    it('takes Class Teacher remarks and sign-offs on the computed revision', async () => {
      await ravi
        .put(`/v1/results/sets/${ids.set}/remarks/${school.child}`, {
          remark: 'A steady, curious term.',
        })
        .expect(200);
      await meera
        .put(`/v1/results/sets/${ids.set}/remarks/${school.child}`, { remark: 'Mine' })
        .expect(403);
      const blocked = await priya.post(`/v1/results/sets/${ids.set}/publish`).expect(409);
      expect(blocked.body.error.details.blockers).toEqual(['principal_not_signed']);
      await ravi
        .post(`/v1/results/sets/${ids.set}/sign`, { kind: 'class', groupId: school.section8A })
        .expect(201);
      await ravi.post(`/v1/results/sets/${ids.set}/sign`, { kind: 'principal' }).expect(403);
      const signed = await priya
        .post(`/v1/results/sets/${ids.set}/sign`, { kind: 'principal' })
        .expect(201);
      expect(signed.body.principalSigned).toMatchObject({ name: 'Priya Menon' });
      expect(signed.body.sections).toEqual([
        expect.objectContaining({
          groupId: school.section8A,
          classSigned: expect.objectContaining({ name: 'Ravi Kumar' }),
        }),
      ]);
      expect(signed.body.blockers).toEqual([]);
    });

    it('holds results for fee dues only when the organisation turns that on', async () => {
      const off = await priya
        .put(`/v1/results/sets/${ids.set}/holds/${school.child}`, { reason: 'fee_dues' })
        .expect(409);
      expect(off.body.error.code).toBe('fee_hold_off');
      await priya.patch('/v1/results/settings', { holdForFeeDues: true }).expect(403);
      await owner.patch('/v1/results/settings', { holdForFeeDues: true }).expect(200);
      await priya
        .put(`/v1/results/sets/${ids.set}/holds/${school.child}`, {
          reason: 'fee_dues',
          note: 'Term fee due',
        })
        .expect(200);
      await meera
        .put(`/v1/results/sets/${ids.set}/holds/${school.classmate}`, { reason: 'other' })
        .expect(403);
    });

    it('publishes with report cards generated in the background', async () => {
      await meera.post(`/v1/results/sets/${ids.set}/publish`).expect(403);
      const p = await priya.post(`/v1/results/sets/${ids.set}/publish`).expect(202);
      expect(p.body.status).toBe('publishing');
      await settle();
      const s = await owner.get(`/v1/results/sets/${ids.set}`).expect(200);
      expect(s.body).toMatchObject({
        status: 'published',
        publishedRevision: 1,
        job: { kind: 'report_cards', status: 'succeeded' },
      });
      const cards = await world.regions.in.asSystem(school.tenantId, (trx) =>
        trx
          .selectFrom('app.report_card')
          .select(['student_id', 'file_key', 'size_bytes'])
          .execute(),
      );
      expect(cards).toHaveLength(2);
      const storage = world.regions.in.app.get<ObjectStorage>(STORAGE);
      const chunks: Buffer[] = [];
      for await (const c of await storage.get(cards[0]!.file_key)) chunks.push(c as Buffer);
      expect(Buffer.concat(chunks).subarray(0, 5).toString()).toBe('%PDF-');
    });

    it('keeps a withheld result from the family until the hold is released', async () => {
      const held = await parent.get('/v1/results/mine').expect(200);
      expect(held.body.results).toEqual([
        expect.objectContaining({
          name: 'Term 1 result',
          studentId: school.child,
          withheld: true,
          result: null,
        }),
      ]);
      const card = await child
        .get(`/v1/results/sets/${ids.set}/report-cards/${school.child}`)
        .expect(403);
      expect(card.body.error.code).toBe('withheld');
      // Staff still see it.
      const staff = await owner.get(`/v1/students/${school.child}/results`).expect(200);
      expect(staff.body.results[0]).toMatchObject({ withheld: true, result: { grade: 'A2' } });

      await priya.delete(`/v1/results/sets/${ids.set}/holds/${school.child}`).expect(200);
      for (const c of [parent, child]) {
        const r = await c.get('/v1/results/mine').expect(200);
        expect(r.body.results[0]).toMatchObject({
          withheld: false,
          reportCard: true,
          result: { percentage: 90.5, grade: 'A2', rank: 1, remark: 'A steady, curious term.' },
        });
      }
      const link = await parent
        .get(`/v1/results/sets/${ids.set}/report-cards/${school.child}`)
        .expect(200);
      expect(link.body.url).toBeTruthy();
      // A parent sees their own child only: not the class list, nor a classmate's card.
      await parent.get(`/v1/results/sets/${ids.set}/rows?groupId=${school.section8A}`).expect(403);
      await parent.get(`/v1/results/sets/${ids.set}/report-cards/${school.classmate}`).expect(403);
      await child.get(`/v1/students/${school.classmate}/results`).expect(403);
    });

    it('does not change published results when the scheme is edited', async () => {
      const cbse = (await owner.get(`/v1/grading/schemes/${ids.scheme}`).expect(200)).body
        .versions[0].rules;
      const stricter = {
        ...cbse,
        bands: cbse.bands.map((b: { min: number; grade: string }) =>
          b.grade === 'A1'
            ? { ...b, min: 95 }
            : b.grade === 'A2'
              ? { ...b, min: 92 }
              : b.grade === 'B1'
                ? { ...b, min: 85 }
                : b,
        ),
      };
      // Bands must still descend: B1 85 needs A2 above it, which it is (92).
      const v2 = await owner
        .post(`/v1/grading/schemes/${ids.scheme}/versions`, {
          rules: stricter,
          note: 'Stricter top grades',
        })
        .expect(201);
      expect(v2.body.version).toBe(2);
      const versions = (await owner.get(`/v1/grading/schemes/${ids.scheme}`).expect(200)).body
        .versions;
      expect(
        versions.map((v: { version: number; resultSets: number }) => [v.version, v.resultSets]),
      ).toEqual([
        [2, 0],
        [1, 1],
      ]);
      expect(versions[1].rules).toEqual(cbse);
      const [edit] = await audits('grading.scheme_versioned');
      expect(edit!.metadata).toMatchObject({ version: 2, note: 'Stricter top grades' });

      const before = (await child.get('/v1/results/mine').expect(200)).body.results[0].result;
      expect(before.grade).toBe('A2');

      // Moving the set to version 2 and recomputing makes a new draft revision; the
      // published one is what the family still sees.
      const moved = await owner
        .patch(`/v1/results/sets/${ids.set}`, { schemeVersionId: v2.body.versionId })
        .expect(200);
      expect(moved.body).toMatchObject({ stale: true, scheme: { version: 2 } });
      await owner.post(`/v1/results/sets/${ids.set}/compute`).expect(202);
      await settle();
      const s = await owner.get(`/v1/results/sets/${ids.set}`).expect(200);
      expect(s.body).toMatchObject({
        revision: 2,
        publishedRevision: 1,
        status: 'computed',
        principalSigned: null,
      });
      const draft = await owner.get(`/v1/results/sets/${ids.set}/rows`).expect(200);
      expect(
        draft.body.rows.find((r: { studentId: string }) => r.studentId === school.child),
      ).toMatchObject({
        grade: 'B1',
      });
      const after = (await child.get('/v1/results/mine').expect(200)).body.results[0].result;
      expect(after).toEqual(before);
      // The application cannot rewrite a stored result or a scheme version.
      await expect(
        world.regions.in.asSystem(school.tenantId, (trx) =>
          sql`update app.result set grade = 'X' where student_id = ${school.child}`.execute(trx),
        ),
      ).rejects.toThrow(/permission denied/);
      await expect(
        world.regions.in.asSystem(school.tenantId, (trx) =>
          sql`update app.grading_scheme_version set rules = '{}'::jsonb`.execute(trx),
        ),
      ).rejects.toThrow(/permission denied/);
    });

    it('marks results stale when a mark changes after lock, and refuses to publish them', async () => {
      await priya.post(`/v1/results/sets/${ids.set}/sign`, { kind: 'principal' }).expect(201);
      await priya
        .put('/v1/marks/sheet', {
          ...marks(ids.hyMaths, [[school.classmate, 44]]),
          reason: 'Missed page',
        })
        .expect(200);
      const s = await owner.get(`/v1/results/sets/${ids.set}`).expect(200);
      expect(s.body.stale).toBe(true);
      expect(s.body.blockers).toContain('stale');
      const r = await priya.post(`/v1/results/sets/${ids.set}/publish`).expect(409);
      expect(r.body.error.details.blockers).toContain('stale');
    });

    it('reports analytics, on plans that include them', async () => {
      const a = await priya.get(`/v1/results/sets/${ids.set}/analytics`).expect(200);
      expect(a.body).toMatchObject({
        students: 2,
        outcomes: { pass: 1, fail: 1, incomplete: 0 },
        metric: 'percentage',
      });
      expect(a.body.subjects.map((x: { subjectName: string }) => x.subjectName)).toEqual([
        'Mathematics',
        'Science',
      ]);
      expect(a.body.sections).toEqual([
        expect.objectContaining({ groupId: school.section8A, students: 2, passRate: 50 }),
      ]);
      await parent.get(`/v1/results/sets/${ids.set}/analytics`).expect(403);

      const resolver = world.regions.in.app.get(TenantResolver);
      const was = await world.regions.in.asSystem(school.tenantId, (trx) =>
        trx.selectFrom('app.tenant').select('features').executeTakeFirstOrThrow(),
      );
      await world.regions.in.asSystem(school.tenantId, (trx) =>
        trx
          .updateTable('app.tenant')
          .set({ features: ['custom_roles'] })
          .execute(),
      );
      resolver.invalidate(school.tenantId);
      try {
        const r = await priya.get(`/v1/results/sets/${ids.set}/analytics`).expect(403);
        expect(r.body.error.code).toBe('feature_not_in_plan');
      } finally {
        await world.regions.in.asSystem(school.tenantId, (trx) =>
          trx.updateTable('app.tenant').set({ features: was.features }).execute(),
        );
        resolver.invalidate(school.tenantId);
      }
    });

    it('keeps results and online tests out of plans without those modules', async () => {
      const resolver = world.regions.in.app.get(TenantResolver);
      const was = await world.regions.in.asSystem(school.tenantId, (trx) =>
        trx.selectFrom('app.tenant').select('enabled_modules').executeTakeFirstOrThrow(),
      );
      await world.regions.in.asSystem(school.tenantId, (trx) =>
        trx
          .updateTable('app.tenant')
          .set({
            enabled_modules: [
              'core',
              'people',
              'attendance',
              'fees',
              'assessment',
              'timetable',
              'communication',
              'reports',
            ],
          })
          .execute(),
      );
      resolver.invalidate(school.tenantId);
      try {
        // Starter: assessments and marks, but no results or online tests.
        await owner.get('/v1/assessments').expect(200);
        const r = await owner.post(`/v1/results/sets/${ids.set}/compute`).expect(403);
        expect(r.body.error.code).toBe('module_not_in_plan');
        expect((await owner.get('/v1/online-tests').expect(403)).body.error.code).toBe(
          'module_not_in_plan',
        );
      } finally {
        await world.regions.in.asSystem(school.tenantId, (trx) =>
          trx.updateTable('app.tenant').set({ enabled_modules: was.enabled_modules }).execute(),
        );
        resolver.invalidate(school.tenantId);
      }
    });
  });

  describe('online tests', () => {
    it('builds a test from the question bank and auto-grades an attempt', async () => {
      const quiz = await owner
        .post('/v1/assessments', {
          groupId: school.class8,
          name: 'Online quiz',
          kind: 'online_test',
          startsOn: today,
          lockOn: addDays(today, 30),
        })
        .expect(201);
      ids.quizPaper = (
        await owner
          .post(`/v1/assessments/${quiz.body.id}/components`, {
            subjectId: school.maths,
            maxMarks: 10,
          })
          .expect(201)
      ).body.id;
      const q = async (text: string, options: string[], correct: number[], marksFor = 1) =>
        (
          await meera
            .post('/v1/questions', {
              groupId: school.section8A,
              subjectId: school.maths,
              text,
              options,
              correct,
              marks: marksFor,
            })
            .expect(201)
        ).body.id as string;
      ids.q1 = await q('2 + 2 = ?', ['3', '4', '5'], [1], 2);
      ids.q2 = await q('Which are prime?', ['2', '4', '5', '9'], [0, 2], 2);
      ids.q3 = await q('7 x 6 = ?', ['42', '36'], [0]);
      await sunil
        .post('/v1/questions', {
          groupId: school.section8A,
          subjectId: school.maths,
          text: 'x',
          options: ['a', 'b'],
          correct: [0],
        })
        .expect(403);
      const bad = await meera
        .post('/v1/questions', {
          groupId: school.section8A,
          subjectId: school.maths,
          text: 'x',
          options: ['a', 'b'],
          correct: [3],
        })
        .expect(400);
      expect(bad.body.error.code).toBe('validation_failed');

      const now = Date.now();
      const t = await meera
        .post('/v1/online-tests', {
          groupId: school.section8A,
          subjectId: school.maths,
          title: 'Numbers quiz',
          opensAt: new Date(now - 60_000).toISOString(),
          closesAt: new Date(now + 3_600_000).toISOString(),
          durationMinutes: 20,
          negativeMarking: 0.5,
          componentId: ids.quizPaper,
          questions: [{ questionId: ids.q1 }, { questionId: ids.q2 }, { questionId: ids.q3 }],
        })
        .expect(201);
      ids.test = t.body.id;
      expect(t.body.totalMarks).toBe(5);
      expect((await child.get('/v1/online-tests/mine').expect(200)).body.tests).toEqual([]);
      await meera.post(`/v1/online-tests/${ids.test}/publish`).expect(201);
      // The bank can change; the published test keeps its copy.
      await meera
        .patch(`/v1/questions/${ids.q3}`, {
          groupId: school.section8A,
          subjectId: school.maths,
          text: 'Changed',
          options: ['1', '2'],
          correct: [1],
        })
        .expect(200);

      const mine = await child.get('/v1/online-tests/mine').expect(200);
      expect(mine.body.tests).toEqual([
        expect.objectContaining({ id: ids.test, state: 'open', title: 'Numbers quiz' }),
      ]);
      await child.get(`/v1/online-tests/${ids.test}`).expect(403);
      await parent.post(`/v1/online-tests/${ids.test}/start`).expect(403);

      const paper = await child.post(`/v1/online-tests/${ids.test}/start`).expect(201);
      expect(paper.body.attempt.state).toBe('in_progress');
      expect(paper.body.questions).toHaveLength(3);
      for (const qn of paper.body.questions) expect(qn).not.toHaveProperty('correct');
      expect(paper.body.questions.find((x: { id: string }) => x.id === ids.q3).text).toBe(
        '7 x 6 = ?',
      );
      const again = await child.post(`/v1/online-tests/${ids.test}/start`).expect(201);
      expect(again.body.questions.map((x: { id: string }) => x.id)).toEqual(
        paper.body.questions.map((x: { id: string }) => x.id),
      );

      await child
        .put(`/v1/online-tests/${ids.test}/answers`, { answers: { [ids.q1]: ['b'] } })
        .expect(200);
      // q1 right (+2), q2 wrong (-1), q3 right (+1) = 2 of 5.
      const done = await child
        .post(`/v1/online-tests/${ids.test}/submit`, {
          answers: { [ids.q2]: ['a'], [ids.q3]: ['a'] },
        })
        .expect(201);
      expect(done.body.attempt).toMatchObject({ state: 'submitted', score: 2, maxScore: 5 });
      const closed = await child
        .put(`/v1/online-tests/${ids.test}/answers`, { answers: { [ids.q2]: ['a', 'c'] } })
        .expect(409);
      expect(closed.body.error.code).toBe('test_closed');

      const attempts = await meera.get(`/v1/online-tests/${ids.test}/attempts`).expect(200);
      expect(attempts.body.students).toEqual([
        expect.objectContaining({
          studentId: school.child,
          state: 'submitted',
          score: 2,
          maxScore: 5,
        }),
        expect.objectContaining({ studentId: school.classmate, state: 'not_started' }),
      ]);
      // Scores go into the linked paper through normal mark entry: 2/5 of 10 = 4.
      const copy = await meera.post(`/v1/online-tests/${ids.test}/copy-to-marks`).expect(201);
      expect(copy.body).toMatchObject({ copied: 1, changed: 1 });
      const sheet = await meera
        .get(`/v1/marks/sheet?componentId=${ids.quizPaper}&groupId=${school.section8A}`)
        .expect(200);
      expect(sheet.body.students.find((s: { id: string }) => s.id === school.child)).toMatchObject({
        score: 4,
        status: 'scored',
      });
    });

    it('grades an attempt whose time ran out when it is next read', async () => {
      const now = Date.now();
      const t = await meera
        .post('/v1/online-tests', {
          groupId: school.section8A,
          subjectId: school.maths,
          title: 'Speed round',
          opensAt: new Date(now - 60_000).toISOString(),
          closesAt: new Date(now + 3_600_000).toISOString(),
          durationMinutes: 5,
          showScore: 'after_close',
          questions: [{ questionId: ids.q1 }],
        })
        .expect(201);
      await meera.post(`/v1/online-tests/${t.body.id}/publish`).expect(201);
      await child.post(`/v1/online-tests/${t.body.id}/start`).expect(201);
      await child
        .put(`/v1/online-tests/${t.body.id}/answers`, { answers: { [ids.q1]: ['b'] } })
        .expect(200);
      await world.regions.in.asSystem(school.tenantId, (trx) =>
        trx
          .updateTable('app.online_test_attempt')
          .set({ deadline_at: new Date(now - 1000) })
          .where('test_id', '=', t.body.id)
          .execute(),
      );
      const r = await child.get(`/v1/online-tests/${t.body.id}/attempt`).expect(200);
      // Graded, but the score waits for the test to close.
      expect(r.body.attempt).toMatchObject({
        state: 'submitted',
        score: null,
        scoreHiddenUntilClose: true,
      });
      const staff = await meera.get(`/v1/online-tests/${t.body.id}/attempts`).expect(200);
      expect(staff.body.students[0]).toMatchObject({ state: 'submitted', score: 2 });
    });
  });

  describe('scale', () => {
    it(
      'computes results and report cards for a 5,000-student school in the background',
      { timeout: 600_000 },
      async () => {
        const big = await seedSchool(world.regions.in, 'p7big', 'owner@p7big.test');
        const bigOwner = api(
          world,
          'in',
          (await mfaSession(world, big.ownerEmail, 'in')).token,
          big.tenantId,
        );
        await bigOwner
          .post('/v1/academic-years', {
            name: 'Big year',
            startsOn: addDays(today, -200),
            endsOn: addDays(today, 200),
            isCurrent: true,
          })
          .expect(201);
        const subjects: string[] = [big.maths];
        for (const name of ['English', 'Science', 'Social science', 'Hindi'])
          subjects.push((await bigOwner.post('/v1/subjects', { name }).expect(201)).body.id);
        const grade10 = (
          await bigOwner
            .post('/v1/groups', { branchId: big.mainBranch, kind: 'class', name: 'Class 10' })
            .expect(201)
        ).body.id as string;
        const sections: string[] = [];
        for (let i = 0; i < 10; i++)
          sections.push(
            (
              await bigOwner
                .post('/v1/groups', {
                  branchId: big.mainBranch,
                  kind: 'section',
                  name: `10-${i + 1}`,
                  parentId: grade10,
                })
                .expect(201)
            ).body.id,
          );
        const exam = await bigOwner
          .post('/v1/assessments', {
            groupId: grade10,
            name: 'Board practice',
            kind: 'exam',
            startsOn: addDays(today, -5),
          })
          .expect(201);
        for (const s of subjects)
          await bigOwner
            .post(`/v1/assessments/${exam.body.id}/components`, { subjectId: s, maxMarks: 80 })
            .expect(201);

        // 5,000 students with 25,000 marks, written directly (the API path is tested above).
        await world.regions.in.asSystem(big.tenantId, async (trx) => {
          await sql`
          insert into app.student (tenant_id, branch_id, group_id, full_name, roll_no)
          select ${big.tenantId}::uuid, ${big.mainBranch}::uuid,
                 (${sql.val(sections)}::uuid[])[1 + (n % 10)], 'Student ' || n, (n / 10 + 1)::text
            from generate_series(1, 5000) n`.execute(trx);
          await sql`
          insert into app.mark (tenant_id, component_id, student_id, score, status, updated_at)
          select ${big.tenantId}::uuid, c.id, s.id, (abs(hashtext(s.id::text || c.id::text)) % 81), 'scored', now()
            from app.student s cross join app.assessment_component c
           where s.group_id = any(${sql.val(sections)}::uuid[]) and c.assessment_id = ${exam.body.id}::uuid`.execute(
            trx,
          );
          await sql`
          insert into app.mark_sheet (tenant_id, component_id, group_id, status, approved_at, updated_at)
          select ${big.tenantId}::uuid, c.id, g, 'approved', now(), now()
            from app.assessment_component c cross join unnest(${sql.val(sections)}::uuid[]) g
           where c.assessment_id = ${exam.body.id}::uuid`.execute(trx);
        });
        const scheme = await bigOwner
          .post('/v1/grading/schemes', { name: 'CBSE', templateKey: 'cbse' })
          .expect(201);
        const set = await bigOwner
          .post('/v1/results/sets', {
            groupId: grade10,
            name: 'Practice result',
            schemeVersionId: scheme.body.versionId,
            rankScope: 'class',
            showPercentile: true,
            assessments: [{ assessmentId: exam.body.id, weight: 1 }],
          })
          .expect(201);

        let t = Date.now();
        const started = await bigOwner.post(`/v1/results/sets/${set.body.id}/compute`).expect(202);
        const queuedIn = Date.now() - t;
        await world.regions.in.jobs.idle();
        const computeMs = Date.now() - t;
        const computed = await bigOwner.get(`/v1/results/sets/${set.body.id}`).expect(200);
        expect(computed.body).toMatchObject({ status: 'computed', revision: 1 });
        expect(computed.body.job).toMatchObject({
          id: started.body.jobId,
          status: 'succeeded',
          result: { students: 5000 },
        });
        const ranks = await world.regions.in.asSystem(big.tenantId, (trx) =>
          trx
            .selectFrom('app.result')
            .select([
              (eb) => eb.fn.countAll<string>().as('n'),
              (eb) => eb.fn.min('rank').as('top'),
              (eb) => eb.fn.max('rank').as('last'),
            ])
            .where('result_set_id', '=', set.body.id)
            .executeTakeFirstOrThrow(),
        );
        expect(Number(ranks.n)).toBe(5000);
        expect(ranks.top).toBe(1);

        await bigOwner
          .post(`/v1/results/sets/${set.body.id}/sign`, { kind: 'principal' })
          .expect(201);
        t = Date.now();
        await bigOwner.post(`/v1/results/sets/${set.body.id}/publish`).expect(202);
        const publishQueuedIn = Date.now() - t;
        await world.regions.in.jobs.idle();
        const publishMs = Date.now() - t;
        const published = await bigOwner.get(`/v1/results/sets/${set.body.id}`).expect(200);
        expect(published.body).toMatchObject({ status: 'published', publishedRevision: 1 });
        const cards = await world.regions.in.asSystem(big.tenantId, (trx) =>
          trx
            .selectFrom('app.report_card')
            .select((eb) => eb.fn.countAll<string>().as('n'))
            .where('result_set_id', '=', set.body.id)
            .executeTakeFirstOrThrow(),
        );
        expect(Number(cards.n)).toBe(5000);
        // The requests only queue the work: they return at once, whatever the school size.
        expect(queuedIn).toBeLessThan(2000);
        expect(publishQueuedIn).toBeLessThan(2000);
        console.log(
          `5,000 students: compute ${computeMs} ms, report cards and publish ${publishMs} ms`,
        );
      },
    );
  });
});

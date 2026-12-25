import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { sql } from 'kysely';
import { z } from '@edusaas/config';
import type { GradingRules, SubjectResult } from '@edusaas/domain';
import type { Target } from '@edusaas/permissions';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../authz/authorization.service';
import { RequirePermission } from '../authz/decorators';
import { AppError, badRequest, conflict, forbidden, notFound } from '../common/errors';
import {
  Ctx,
  requireMember,
  requireSession,
  requireTenant,
  type RequestContext,
} from '../common/request-context';
import { text } from '../common/tenant-data';
import { parse, uuid } from '../common/validation';
import { NO_STUDENT } from '../attendance/attendance.service';
import { DataJobsService } from '../data/data-jobs.service';
import { type ObjectStorage, STORAGE } from '../infra/storage';
import type { GroupTree } from '../org/group-tree';
import { PeopleService } from '../people/people.service';
import { TenantDb, type TenantTrx } from '../tenancy/tenant-db.service';
import { AssessmentService, P } from './assessment.service';

/** Report-card download links last 5 minutes. */
const LINK_SECONDS = 300;

type SetRow = Awaited<ReturnType<ResultsController['loadSet']>>;

const n = (v: string | null) => (v === null ? null : Number(v));

const setFields = z.object({
  name: text(80),
  schemeVersionId: uuid,
  templateId: uuid.nullable().optional(),
  rankScope: z.enum(['none', 'section', 'class']).default('none'),
  showPercentile: z.boolean().default(false),
  assessments: z
    .array(z.object({ assessmentId: uuid, weight: z.number().positive().max(1000) }))
    .min(1)
    .max(20),
});

/**
 * Result sets, revisions, sign-off, holds and publishing (ADR 0009 §4–5, §8). Computing
 * and publishing run as background data jobs; students and parents see only the
 * published revision, and nothing while their result is withheld.
 */
@Controller('v1')
export class ResultsController {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly people: PeopleService,
    private readonly svc: AssessmentService,
    private readonly jobs: DataJobsService,
    @Inject(STORAGE) private readonly storage: ObjectStorage,
  ) {}

  /** A staff target for the set's class: never matched by self or linked_children grants. */
  private target(tree: GroupTree, groupId: string): Target {
    return { ...tree.target(groupId), studentId: NO_STUDENT };
  }

  async loadSet(trx: TenantTrx, id: string, lock = false) {
    let q = trx.selectFrom('app.result_set').selectAll().where('id', '=', id);
    if (lock) q = q.forUpdate();
    const s = await q.executeTakeFirst();
    if (!s) throw notFound('Result set');
    return s;
  }

  // ---------------------------------------------------------------- sets

  @Get('results/sets')
  @RequirePermission(P.RESULTS_VIEW)
  async list(@Query() q: Record<string, string>, @Ctx() ctx: RequestContext) {
    const f = parse(z.object({ academicYearId: uuid.optional() }), q);
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const year = await this.svc.year(trx, f.academicYearId);
      const sets = await trx
        .selectFrom('app.result_set as rs')
        .innerJoin('app.grading_scheme_version as v', 'v.id', 'rs.scheme_version_id')
        .innerJoin('app.grading_scheme as g', 'g.id', 'v.scheme_id')
        .selectAll('rs')
        .select(['g.name as scheme_name', 'v.version as scheme_version'])
        .where('rs.academic_year_id', '=', year.id)
        .orderBy('rs.created_at', 'desc')
        .execute();
      return {
        academicYear: { id: year.id, name: year.name },
        sets: sets
          .filter((s) => {
            const t = this.target(tree, s.group_id);
            return this.authz.can(ctx, P.RESULTS_VIEW, t) || this.authz.can(ctx, P.COMPUTE, t);
          })
          .map((s) => ({
            id: s.id,
            name: s.name,
            groupId: s.group_id,
            groupName: tree.displayName(s.group_id),
            termId: s.term_id,
            schemeName: s.scheme_name,
            schemeVersion: s.scheme_version,
            status: s.status,
            revision: s.revision,
            publishedRevision: s.published_revision,
            stale: s.stale,
            computedAt: s.computed_at,
            publishedAt: s.published_at,
          })),
        canCreate: this.authz.holdsAnywhere(ctx, P.COMPUTE),
      };
    });
  }

  @Post('results/sets')
  @RequirePermission(P.COMPUTE)
  async create(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      setFields.extend({
        groupId: uuid,
        academicYearId: uuid.optional(),
        termId: uuid.nullable().optional(),
      }),
      body,
    );
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const g = tree.get(b.groupId);
      if (!g) throw notFound('Group');
      this.authz.authorize(ctx, P.COMPUTE, this.target(tree, g.id));
      const year = await this.svc.year(trx, b.academicYearId);
      if (b.termId) {
        const term = await trx
          .selectFrom('app.term')
          .select('academic_year_id')
          .where('id', '=', b.termId)
          .executeTakeFirst();
        if (!term || term.academic_year_id !== year.id)
          throw badRequest('term_not_in_year', 'The term is not in this academic year');
      }
      await this.checkSetParts(trx, tree, g.id, year.id, b);
      const s = await trx
        .insertInto('app.result_set')
        .values({
          tenant_id: requireTenant(ctx).tenantId,
          branch_id: g.branch_id,
          academic_year_id: year.id,
          term_id: b.termId ?? null,
          group_id: g.id,
          name: b.name,
          scheme_version_id: b.schemeVersionId,
          template_id: b.templateId ?? null,
          rank_scope: b.rankScope,
          show_percentile: b.showPercentile,
          created_by_user_id: requireSession(ctx).userId,
          updated_at: new Date(),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.replaceWeights(trx, requireTenant(ctx).tenantId, s.id, b.assessments);
      await this.audit.record(
        trx,
        ctx,
        'results.set_created',
        { type: 'result_set', id: s.id },
        {
          name: b.name,
          groupId: g.id,
          schemeVersionId: b.schemeVersionId,
          assessments: b.assessments,
        },
      );
      return this.detail(ctx, trx, tree, await this.loadSet(trx, s.id));
    });
  }

  @Get('results/sets/:resultSetId')
  @RequirePermission(P.RESULTS_VIEW)
  async get(@Param('resultSetId') id: string, @Ctx() ctx: RequestContext) {
    const setId = parse(uuid, id);
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const s = await this.loadSet(trx, setId);
      const t = this.target(tree, s.group_id);
      if (!this.authz.can(ctx, P.RESULTS_VIEW, t) && !this.authz.can(ctx, P.COMPUTE, t))
        throw forbidden();
      return this.detail(ctx, trx, tree, s);
    });
  }

  /** Changing what a set is built from makes its current revision stale. */
  @Patch('results/sets/:resultSetId')
  @RequirePermission(P.COMPUTE)
  async update(
    @Param('resultSetId') id: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const setId = parse(uuid, id);
    const b = parse(setFields.partial(), body);
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const s = await this.loadSet(trx, setId, true);
      this.authz.authorize(ctx, P.COMPUTE, this.target(tree, s.group_id));
      this.assertIdle(s);
      await this.checkSetParts(trx, tree, s.group_id, s.academic_year_id, b);
      const changesInputs =
        b.schemeVersionId !== undefined ||
        b.assessments !== undefined ||
        b.rankScope !== undefined ||
        b.showPercentile !== undefined;
      await trx
        .updateTable('app.result_set')
        .set({
          ...(b.name ? { name: b.name } : {}),
          ...(b.schemeVersionId ? { scheme_version_id: b.schemeVersionId } : {}),
          ...(b.templateId !== undefined ? { template_id: b.templateId } : {}),
          ...(b.rankScope ? { rank_scope: b.rankScope } : {}),
          ...(b.showPercentile !== undefined ? { show_percentile: b.showPercentile } : {}),
          ...(changesInputs && s.revision > 0 ? { stale: true } : {}),
          updated_at: new Date(),
        })
        .where('id', '=', s.id)
        .execute();
      if (b.assessments)
        await this.replaceWeights(trx, requireTenant(ctx).tenantId, s.id, b.assessments);
      await this.audit.record(
        trx,
        ctx,
        'results.set_updated',
        { type: 'result_set', id: s.id },
        {
          ...b,
          ...(b.schemeVersionId && b.schemeVersionId !== s.scheme_version_id
            ? { schemeVersionFrom: s.scheme_version_id }
            : {}),
        },
      );
      return this.detail(ctx, trx, tree, await this.loadSet(trx, s.id));
    });
  }

  @Delete('results/sets/:resultSetId')
  @RequirePermission(P.COMPUTE)
  async remove(@Param('resultSetId') id: string, @Ctx() ctx: RequestContext) {
    const setId = parse(uuid, id);
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const s = await this.loadSet(trx, setId, true);
      this.authz.authorize(ctx, P.COMPUTE, this.target(tree, s.group_id));
      this.assertIdle(s);
      if (s.published_revision !== null)
        throw conflict('published', 'A published result set cannot be deleted');
      await trx.deleteFrom('app.result_set').where('id', '=', s.id).execute();
      await this.audit.record(
        trx,
        ctx,
        'results.set_deleted',
        { type: 'result_set', id: s.id },
        { name: s.name },
      );
      return { ok: true };
    });
  }

  /** Starts the background computation (ADR 0009 §4). */
  @Post('results/sets/:resultSetId/compute')
  @HttpCode(202)
  @RequirePermission(P.COMPUTE)
  async compute(@Param('resultSetId') id: string, @Ctx() ctx: RequestContext) {
    const setId = parse(uuid, id);
    const tenantId = requireTenant(ctx).tenantId;
    const job = await this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const s = await this.loadSet(trx, setId, true);
      this.authz.authorize(ctx, P.COMPUTE, this.target(tree, s.group_id));
      this.assertIdle(s);
      const j = await this.jobs.create(trx, tenantId, {
        kind: 'results_compute',
        params: { resultSetId: s.id },
        requestedByUserId: requireSession(ctx).userId,
      });
      await trx
        .updateTable('app.result_set')
        .set({ status: 'computing', job_id: j.id, updated_at: new Date() })
        .where('id', '=', s.id)
        .execute();
      await this.audit.record(
        trx,
        ctx,
        'results.compute_requested',
        { type: 'result_set', id: s.id },
        { jobId: j.id },
      );
      return j;
    });
    this.jobs.wake(tenantId, job.id);
    return { jobId: job.id, status: 'computing' };
  }

  /** Rows of the current revision (staff), one section or all the caller can see. */
  @Get('results/sets/:resultSetId/rows')
  @RequirePermission(P.RESULTS_VIEW)
  async rows(
    @Param('resultSetId') id: string,
    @Query() q: Record<string, string>,
    @Ctx() ctx: RequestContext,
  ) {
    const setId = parse(uuid, id);
    const f = parse(z.object({ groupId: uuid.optional() }), q);
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const s = await this.loadSet(trx, setId);
      const groups = tree
        .descendants(s.group_id)
        .filter((g) => !f.groupId || g === f.groupId)
        .filter((g) => {
          const t = this.target(tree, g);
          return this.authz.can(ctx, P.RESULTS_VIEW, t) || this.authz.can(ctx, P.COMPUTE, t);
        });
      if (f.groupId && !groups.length) throw forbidden();
      const rows =
        s.revision > 0 && groups.length
          ? await trx
              .selectFrom('app.result as r')
              .innerJoin('app.student as st', 'st.id', 'r.student_id')
              .leftJoin('app.result_remark as rm', (j) =>
                j
                  .onRef('rm.result_set_id', '=', 'r.result_set_id')
                  .onRef('rm.student_id', '=', 'r.student_id'),
              )
              .leftJoin('app.result_hold as h', (j) =>
                j
                  .onRef('h.result_set_id', '=', 'r.result_set_id')
                  .onRef('h.student_id', '=', 'r.student_id'),
              )
              .selectAll('r')
              .select([
                'st.full_name',
                'st.roll_no',
                'st.admission_no',
                'rm.remark',
                'h.reason as hold_reason',
                'h.note as hold_note',
              ])
              .where('r.result_set_id', '=', s.id)
              .where('r.revision', '=', s.revision)
              .where('r.group_id', 'in', groups)
              .orderBy('r.group_id')
              .orderBy(sql`nullif(regexp_replace(st.roll_no, '\\D', '', 'g'), '')::int nulls last`)
              .orderBy('st.full_name')
              .execute()
          : [];
      const subjectIds = [
        ...new Set(
          rows.flatMap((r) => (r.subjects as unknown as SubjectResult[]).map((x) => x.subjectId)),
        ),
      ];
      const subjects = subjectIds.length
        ? await trx
            .selectFrom('app.subject')
            .select(['id', 'name'])
            .where('id', 'in', subjectIds)
            .orderBy('name')
            .execute()
        : [];
      const canHold = this.mayHold(ctx, tree, s.group_id);
      return {
        revision: s.revision,
        subjects,
        rows: rows.map((r) => ({
          studentId: r.student_id,
          name: r.full_name,
          rollNo: r.roll_no,
          admissionNo: r.admission_no,
          groupId: r.group_id,
          groupName: tree.displayName(r.group_id),
          percentage: n(r.percentage),
          grade: r.grade,
          gpa: n(r.gpa),
          cgpa: n(r.cgpa),
          outcome: r.outcome,
          rank: r.rank,
          percentile: n(r.percentile),
          attendance: r.attendance,
          subjects: r.subjects,
          remark: r.remark,
          hold: r.hold_reason ? { reason: r.hold_reason, note: r.hold_note } : null,
          canRemark:
            s.status !== 'publishing' &&
            s.status !== 'published' &&
            this.authz.can(ctx, P.SIGN_CLASS, this.target(tree, r.group_id)),
          canHold,
        })),
      };
    });
  }

  @Put('results/sets/:resultSetId/remarks/:studentId')
  @RequirePermission(P.SIGN_CLASS)
  async remark(
    @Param('resultSetId') id: string,
    @Param('studentId') sid: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const setId = parse(uuid, id);
    const studentId = parse(uuid, sid);
    const b = parse(z.object({ remark: z.string().trim().max(1000) }), body);
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const s = await this.loadSet(trx, setId);
      const st = await this.studentInSet(trx, tree, s, studentId);
      this.authz.authorize(ctx, P.SIGN_CLASS, this.target(tree, st.group_id));
      if (s.status === 'publishing' || s.status === 'published')
        throw conflict(
          'published',
          'Remarks are fixed once results are published; recompute to change them',
        );
      if (b.remark)
        await trx
          .insertInto('app.result_remark')
          .values({
            tenant_id: requireTenant(ctx).tenantId,
            result_set_id: s.id,
            student_id: studentId,
            remark: b.remark,
            updated_by_user_id: requireSession(ctx).userId,
            updated_at: new Date(),
          })
          .onConflict((oc) =>
            oc.columns(['tenant_id', 'result_set_id', 'student_id']).doUpdateSet({
              remark: b.remark,
              updated_by_user_id: requireSession(ctx).userId,
              updated_at: new Date(),
            }),
          )
          .execute();
      else
        await trx
          .deleteFrom('app.result_remark')
          .where('result_set_id', '=', s.id)
          .where('student_id', '=', studentId)
          .execute();
      return { remark: b.remark || null };
    });
  }

  /** Class Teacher signs a section; the Principal signs the set. Both name the revision. */
  @Post('results/sets/:resultSetId/sign')
  @RequirePermission(P.RESULTS_VIEW)
  async sign(@Param('resultSetId') id: string, @Body() body: unknown, @Ctx() ctx: RequestContext) {
    const setId = parse(uuid, id);
    const b = parse(
      z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('class'), groupId: uuid }),
        z.object({ kind: z.literal('principal') }),
      ]),
      body,
    );
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const s = await this.loadSet(trx, setId, true);
      if (b.kind === 'class') {
        if (!tree.descendants(s.group_id).includes(b.groupId))
          throw badRequest('group_not_in_set', 'That group is not part of this result set');
        this.authz.authorize(ctx, P.SIGN_CLASS, this.target(tree, b.groupId));
      } else this.authz.authorize(ctx, P.SIGN_PRINCIPAL, this.target(tree, s.group_id));
      if (s.status !== 'computed' || s.revision === 0)
        throw conflict('not_computed', 'Compute the results before signing them off');
      if (s.stale)
        throw conflict(
          'stale',
          'Marks or settings changed since the results were computed; recompute first',
        );
      await trx
        .insertInto('app.result_signoff')
        .values({
          tenant_id: requireTenant(ctx).tenantId,
          result_set_id: s.id,
          revision: s.revision,
          kind: b.kind,
          group_id: b.kind === 'class' ? b.groupId : null,
          signed_by_user_id: requireSession(ctx).userId,
          signer_name: await this.svc.signerName(ctx, trx),
          signed_at: new Date(),
        })
        .onConflict((oc) => oc.doNothing())
        .execute();
      await this.audit.record(
        trx,
        ctx,
        `results.signed_${b.kind}`,
        { type: 'result_set', id: s.id },
        {
          revision: s.revision,
          groupId: b.kind === 'class' ? b.groupId : null,
        },
      );
      return this.detail(ctx, trx, tree, s);
    });
  }

  // ---------------------------------------------------------------- holds (Flow 5)

  /** marks.publish or fees.collect over the student may withhold their result. */
  private mayHold(ctx: RequestContext, tree: GroupTree, groupId: string) {
    const t = this.target(tree, groupId);
    return this.authz.can(ctx, P.PUBLISH, t) || this.authz.can(ctx, P.FEES_COLLECT, t);
  }

  @Put('results/sets/:resultSetId/holds/:studentId')
  async hold(
    @Param('resultSetId') id: string,
    @Param('studentId') sid: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const setId = parse(uuid, id);
    const studentId = parse(uuid, sid);
    const b = parse(
      z.object({
        reason: z.enum(['fee_dues', 'other']),
        note: z.string().trim().max(300).optional(),
      }),
      body,
    );
    this.authz.checkEntitlement(requireTenant(ctx), P.PUBLISH);
    if (!this.authz.holdsAnywhere(ctx, P.PUBLISH) && !this.authz.holdsAnywhere(ctx, P.FEES_COLLECT))
      throw forbidden();
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const s = await this.loadSet(trx, setId);
      const st = await this.studentInSet(trx, tree, s, studentId);
      if (!this.mayHold(ctx, tree, st.group_id)) throw forbidden();
      if (b.reason === 'fee_dues') {
        const setting = await trx
          .selectFrom('app.result_setting')
          .select('hold_for_fee_dues')
          .executeTakeFirst();
        if (!setting?.hold_for_fee_dues)
          throw conflict(
            'fee_hold_off',
            'Holding results for fee dues is turned off in results settings',
          );
      }
      await trx
        .insertInto('app.result_hold')
        .values({
          tenant_id: requireTenant(ctx).tenantId,
          result_set_id: s.id,
          student_id: studentId,
          reason: b.reason,
          note: b.note || null,
          created_by_user_id: requireSession(ctx).userId,
        })
        .onConflict((oc) =>
          oc
            .columns(['tenant_id', 'result_set_id', 'student_id'])
            .doUpdateSet({ reason: b.reason, note: b.note || null }),
        )
        .execute();
      await this.audit.record(
        trx,
        ctx,
        'results.withheld',
        { type: 'result_set', id: s.id },
        { studentId, reason: b.reason },
      );
      return { studentId, hold: { reason: b.reason, note: b.note || null } };
    });
  }

  @Delete('results/sets/:resultSetId/holds/:studentId')
  async release(
    @Param('resultSetId') id: string,
    @Param('studentId') sid: string,
    @Ctx() ctx: RequestContext,
  ) {
    const setId = parse(uuid, id);
    const studentId = parse(uuid, sid);
    this.authz.checkEntitlement(requireTenant(ctx), P.PUBLISH);
    if (!this.authz.holdsAnywhere(ctx, P.PUBLISH) && !this.authz.holdsAnywhere(ctx, P.FEES_COLLECT))
      throw forbidden();
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const s = await this.loadSet(trx, setId);
      const st = await this.studentInSet(trx, tree, s, studentId);
      if (!this.mayHold(ctx, tree, st.group_id)) throw forbidden();
      const r = await trx
        .deleteFrom('app.result_hold')
        .where('result_set_id', '=', s.id)
        .where('student_id', '=', studentId)
        .executeTakeFirst();
      if (!Number(r.numDeletedRows)) throw notFound('Hold');
      await this.audit.record(
        trx,
        ctx,
        'results.released',
        { type: 'result_set', id: s.id },
        { studentId },
      );
      return { studentId, hold: null };
    });
  }

  // ---------------------------------------------------------------- publish

  @Post('results/sets/:resultSetId/publish')
  @HttpCode(202)
  @RequirePermission(P.PUBLISH)
  async publish(@Param('resultSetId') id: string, @Ctx() ctx: RequestContext) {
    const setId = parse(uuid, id);
    const tenantId = requireTenant(ctx).tenantId;
    const job = await this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const s = await this.loadSet(trx, setId, true);
      this.authz.authorize(ctx, P.PUBLISH, this.target(tree, s.group_id));
      const blockers = await this.blockers(trx, tree, s);
      if (blockers.length)
        throw new AppError(409, 'not_ready', 'The results are not ready to publish', { blockers });
      const j = await this.jobs.create(trx, tenantId, {
        kind: 'report_cards',
        params: { resultSetId: s.id, revision: s.revision, userId: requireSession(ctx).userId },
        requestedByUserId: requireSession(ctx).userId,
      });
      await trx
        .updateTable('app.result_set')
        .set({ status: 'publishing', job_id: j.id, updated_at: new Date() })
        .where('id', '=', s.id)
        .execute();
      await this.audit.record(
        trx,
        ctx,
        'results.publish_requested',
        { type: 'result_set', id: s.id },
        {
          revision: s.revision,
          jobId: j.id,
        },
      );
      return j;
    });
    this.jobs.wake(tenantId, job.id);
    return { jobId: job.id, status: 'publishing' };
  }

  /** Why a set cannot be published yet (ADR 0009 §5). */
  private async blockers(trx: TenantTrx, tree: GroupTree, s: SetRow): Promise<string[]> {
    const out: string[] = [];
    if (s.status === 'computing' || s.status === 'publishing') out.push('job_running');
    if (s.revision === 0) out.push('not_computed');
    else if (s.published_revision === s.revision && s.status === 'published')
      out.push('already_published');
    if (s.stale) out.push('stale');
    if ((await this.pendingSheets(trx, tree, s.id)) > 0) out.push('sheets_pending');
    if (s.revision > 0) {
      const p = await trx
        .selectFrom('app.result_signoff')
        .select('id')
        .where('result_set_id', '=', s.id)
        .where('revision', '=', s.revision)
        .where('kind', '=', 'principal')
        .executeTakeFirst();
      if (!p) out.push('principal_not_signed');
    }
    return out;
  }

  /** Mark sheets of the set's assessments that are not approved yet. */
  private async pendingSheets(trx: TenantTrx, tree: GroupTree, setId: string) {
    const comps = await trx
      .selectFrom('app.result_set_assessment as w')
      .innerJoin('app.assessment as a', 'a.id', 'w.assessment_id')
      .innerJoin('app.assessment_component as c', 'c.assessment_id', 'a.id')
      .select(['c.id', 'a.group_id'])
      .where('w.result_set_id', '=', setId)
      .execute();
    if (!comps.length) return 0;
    const sheetGroups = new Map<string, string[]>();
    let expected = 0;
    for (const c of comps) {
      if (!sheetGroups.has(c.group_id))
        sheetGroups.set(c.group_id, await this.svc.sheetGroups(trx, tree, c.group_id));
      expected += sheetGroups.get(c.group_id)!.length;
    }
    const approved = await trx
      .selectFrom('app.mark_sheet')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where(
        'component_id',
        'in',
        comps.map((c) => c.id),
      )
      .where('status', '=', 'approved')
      .executeTakeFirstOrThrow();
    return Math.max(0, expected - Number(approved.n));
  }

  // ---------------------------------------------------------------- students and parents

  /** Published results of the caller and the children they are guardian of. */
  @Get('results/mine')
  @RequirePermission(P.RESULTS_VIEW)
  async mine(@Ctx() ctx: RequestContext) {
    const subject = requireMember(ctx).subject;
    const ids = [...new Set([...subject.studentIds, ...subject.childStudentIds])];
    if (!ids.length) return { results: [] };
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      return { results: await this.published(ctx, trx, tree, ids, true) };
    });
  }

  /** One student's published results (profile page; the trend across sets). */
  @Get('students/:studentId/results')
  @RequirePermission(P.RESULTS_VIEW)
  async student(@Param('studentId') id: string, @Ctx() ctx: RequestContext) {
    const studentId = parse(uuid, id);
    return this.db.run(ctx, async (trx) => {
      const { tree, target } = await this.people.student(ctx, trx, studentId, P.RESULTS_VIEW);
      // Staff (a group-level grant) also see withheld results; the student and parents do not.
      const staff = this.authz.can(ctx, P.RESULTS_VIEW, { ...target, studentId: NO_STUDENT });
      return { results: await this.published(ctx, trx, tree, [studentId], !staff) };
    });
  }

  private async published(
    ctx: RequestContext,
    trx: TenantTrx,
    tree: GroupTree,
    studentIds: string[],
    hideWithheld: boolean,
  ) {
    const rows = await trx
      .selectFrom('app.result as r')
      .innerJoin('app.result_set as rs', (j) =>
        j.onRef('rs.id', '=', 'r.result_set_id').onRef('rs.published_revision', '=', 'r.revision'),
      )
      .innerJoin('app.student as st', 'st.id', 'r.student_id')
      .innerJoin('app.academic_year as y', 'y.id', 'rs.academic_year_id')
      .innerJoin('app.grading_scheme_version as v', 'v.id', 'r.scheme_version_id')
      .leftJoin('app.result_hold as h', (j) =>
        j
          .onRef('h.result_set_id', '=', 'r.result_set_id')
          .onRef('h.student_id', '=', 'r.student_id'),
      )
      .leftJoin('app.result_remark as rm', (j) =>
        j
          .onRef('rm.result_set_id', '=', 'r.result_set_id')
          .onRef('rm.student_id', '=', 'r.student_id'),
      )
      .leftJoin('app.report_card as rc', (j) =>
        j
          .onRef('rc.result_set_id', '=', 'r.result_set_id')
          .onRef('rc.revision', '=', 'r.revision')
          .onRef('rc.student_id', '=', 'r.student_id'),
      )
      .selectAll('r')
      .select([
        'rs.name as set_name',
        'rs.published_at',
        'rs.rank_scope',
        'y.name as year_name',
        'st.full_name',
        'v.rules',
        'h.reason as hold_reason',
        'rm.remark',
        'rc.file_key',
      ])
      .where('r.student_id', 'in', studentIds)
      .orderBy('rs.published_at', 'desc')
      .execute();
    const visible = rows.filter((r) =>
      this.authz.can(ctx, P.RESULTS_VIEW, { ...tree.target(r.group_id), studentId: r.student_id }),
    );
    const subjectIds = [
      ...new Set(
        visible.flatMap((r) => (r.subjects as unknown as SubjectResult[]).map((s) => s.subjectId)),
      ),
    ];
    const subjects = new Map(
      (subjectIds.length
        ? await trx
            .selectFrom('app.subject')
            .select(['id', 'name'])
            .where('id', 'in', subjectIds)
            .execute()
        : []
      ).map((s) => [s.id, s.name]),
    );
    const setIds = [...new Set(visible.map((r) => r.result_set_id))];
    const assessments = setIds.length
      ? await trx
          .selectFrom('app.result_set_assessment as w')
          .innerJoin('app.assessment as a', 'a.id', 'w.assessment_id')
          .select(['w.result_set_id', 'a.id', 'a.name', 'w.weight'])
          .where('w.result_set_id', 'in', setIds)
          .orderBy('a.starts_on')
          .execute()
      : [];
    return visible.map((r) => {
      const withheld = !!r.hold_reason;
      const base = {
        resultSetId: r.result_set_id,
        name: r.set_name,
        academicYear: r.year_name,
        publishedAt: r.published_at,
        studentId: r.student_id,
        studentName: r.full_name,
        withheld,
      };
      if (withheld && hideWithheld) return { ...base, result: null };
      const rules = r.rules as unknown as GradingRules;
      return {
        ...base,
        holdReason: r.hold_reason,
        reportCard: !!r.file_key,
        result: {
          percentage: n(r.percentage),
          grade: r.grade,
          gpa: n(r.gpa),
          cgpa: n(r.cgpa),
          outcome: r.outcome,
          rank: r.rank,
          percentile: n(r.percentile),
          attendance: r.attendance,
          remark: r.remark,
          basis: rules.basis,
          aggregate: rules.aggregate,
          assessments: assessments
            .filter((a) => a.result_set_id === r.result_set_id)
            .map((a) => ({ id: a.id, name: a.name, weight: Number(a.weight) })),
          subjects: (r.subjects as unknown as SubjectResult[]).map((s) => ({
            ...s,
            subjectName: subjects.get(s.subjectId) ?? null,
          })),
          bands: rules.bands,
        },
      };
    });
  }

  /** A five-minute link to a student's report card for the published revision. */
  @Get('results/sets/:resultSetId/report-cards/:studentId')
  @RequirePermission(P.RESULTS_VIEW)
  async reportCard(
    @Param('resultSetId') id: string,
    @Param('studentId') sid: string,
    @Ctx() ctx: RequestContext,
  ) {
    const setId = parse(uuid, id);
    const studentId = parse(uuid, sid);
    return this.db.run(ctx, async (trx) => {
      const { student, target } = await this.people.student(ctx, trx, studentId, P.RESULTS_VIEW);
      const s = await this.loadSet(trx, setId);
      const staff = this.authz.can(ctx, P.RESULTS_VIEW, { ...target, studentId: NO_STUDENT });
      if (s.published_revision === null) throw notFound('Report card');
      if (!staff) {
        const held = await trx
          .selectFrom('app.result_hold')
          .select('reason')
          .where('result_set_id', '=', s.id)
          .where('student_id', '=', studentId)
          .executeTakeFirst();
        if (held)
          throw new AppError(
            403,
            'withheld',
            'This result is withheld. Please contact the office.',
          );
      }
      const card = await trx
        .selectFrom('app.report_card')
        .select('file_key')
        .where('result_set_id', '=', s.id)
        .where('revision', '=', s.published_revision)
        .where('student_id', '=', studentId)
        .executeTakeFirst();
      if (!card) throw notFound('Report card');
      await this.audit.record(
        trx,
        ctx,
        'report_card.downloaded',
        { type: 'result_set', id: s.id },
        { studentId },
      );
      const safe = student.full_name.replace(/[^\w .-]+/g, '').trim() || 'report-card';
      return {
        url: await this.storage.signedUrl(card.file_key, {
          expiresInSeconds: LINK_SECONDS,
          filename: `${safe} - ${s.name}.pdf`.replace(/[^\w .-]+/g, ''),
        }),
        expiresAt: new Date(Date.now() + LINK_SECONDS * 1000).toISOString(),
      };
    });
  }

  // ---------------------------------------------------------------- analytics (§8)

  @Get('results/sets/:resultSetId/analytics')
  @RequirePermission(P.ANALYTICS)
  async analytics(@Param('resultSetId') id: string, @Ctx() ctx: RequestContext) {
    const setId = parse(uuid, id);
    this.authz.requireFeature(ctx, 'analytics');
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const s = await this.loadSet(trx, setId);
      this.authz.authorize(ctx, P.ANALYTICS, this.target(tree, s.group_id));
      if (s.revision === 0) throw conflict('not_computed', 'Compute the results first');
      const version = await trx
        .selectFrom('app.grading_scheme_version')
        .select('rules')
        .where('id', '=', s.scheme_version_id)
        .executeTakeFirstOrThrow();
      const rules = version.rules as unknown as GradingRules;
      const rows = await trx
        .selectFrom('app.result')
        .select(['group_id', 'percentage', 'gpa', 'grade', 'outcome', 'subjects'])
        .where('result_set_id', '=', s.id)
        .where('revision', '=', s.revision)
        .execute();
      const subjectNames = new Map(
        (await trx.selectFrom('app.subject').select(['id', 'name']).execute()).map((x) => [
          x.id,
          x.name,
        ]),
      );
      const grades = rules.bands.map((b) => b.grade);
      const dist = (gs: (string | null)[]) =>
        grades.map((g) => ({ grade: g, count: gs.filter((x) => x === g).length }));
      const stats = (vals: number[]) =>
        vals.length
          ? {
              average: Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 100) / 100,
              highest: Math.max(...vals),
              lowest: Math.min(...vals),
            }
          : { average: null, highest: null, lowest: null };
      const graded = rows.filter((r) => r.outcome !== 'incomplete');
      const bySubject = new Map<string, SubjectResult[]>();
      for (const r of rows)
        for (const sr of r.subjects as unknown as SubjectResult[])
          if (sr.status === 'graded')
            bySubject.set(sr.subjectId, [...(bySubject.get(sr.subjectId) ?? []), sr]);
      const sections = [...new Set(rows.map((r) => r.group_id))];
      const metric = (r: { percentage: string | null; gpa: string | null }) =>
        rules.aggregate === 'gpa' || rules.aggregate === 'credit_gpa' ? n(r.gpa) : n(r.percentage);
      return {
        revision: s.revision,
        metric:
          rules.aggregate === 'gpa' || rules.aggregate === 'credit_gpa' ? 'gpa' : 'percentage',
        students: rows.length,
        outcomes: {
          pass: rows.filter((r) => r.outcome === 'pass').length,
          fail: rows.filter((r) => r.outcome === 'fail').length,
          incomplete: rows.filter((r) => r.outcome === 'incomplete').length,
        },
        overall: {
          ...stats(graded.map(metric).filter((v): v is number => v !== null)),
          grades: rules.aggregate === 'percentage' ? dist(graded.map((r) => r.grade)) : [],
        },
        subjects: [...bySubject.entries()]
          .map(([subjectId, list]) => ({
            subjectId,
            subjectName: subjectNames.get(subjectId) ?? null,
            graded: list.length,
            ...stats(list.map((x) => x.percent!).filter((v) => v !== null)),
            passRate:
              rules.passPercent === null
                ? null
                : Math.round((list.filter((x) => x.passed).length / list.length) * 1000) / 10,
            grades: dist(list.map((x) => x.grade)),
          }))
          .sort((a, b) => (a.subjectName ?? '').localeCompare(b.subjectName ?? '')),
        sections: sections
          .map((g) => {
            const list = graded.filter((r) => r.group_id === g);
            const all = rows.filter((r) => r.group_id === g);
            return {
              groupId: g,
              groupName: tree.displayName(g),
              students: all.length,
              ...stats(list.map(metric).filter((v): v is number => v !== null)),
              passRate: all.length
                ? Math.round((all.filter((r) => r.outcome === 'pass').length / all.length) * 1000) /
                  10
                : null,
            };
          })
          .sort((a, b) => a.groupName.localeCompare(b.groupName)),
      };
    });
  }

  // ---------------------------------------------------------------- helpers

  private assertIdle(s: { status: string }) {
    if (s.status === 'computing' || s.status === 'publishing')
      throw conflict(
        'job_running',
        'Results are being computed or published; wait for it to finish',
      );
  }

  private async studentInSet(
    trx: TenantTrx,
    tree: GroupTree,
    s: { group_id: string },
    studentId: string,
  ) {
    const st = await trx
      .selectFrom('app.student')
      .select(['id', 'group_id'])
      .where('id', '=', studentId)
      .executeTakeFirst();
    if (!st || !tree.descendants(s.group_id).includes(st.group_id)) throw notFound('Student');
    return st;
  }

  private async checkSetParts(
    trx: TenantTrx,
    tree: GroupTree,
    groupId: string,
    yearId: string,
    b: {
      schemeVersionId?: string;
      templateId?: string | null;
      assessments?: { assessmentId: string }[];
    },
  ) {
    if (b.schemeVersionId) {
      const v = await trx
        .selectFrom('app.grading_scheme_version as v')
        .innerJoin('app.grading_scheme as g', 'g.id', 'v.scheme_id')
        .select(['v.id', 'g.archived_at'])
        .where('v.id', '=', b.schemeVersionId)
        .executeTakeFirst();
      if (!v) throw notFound('Grading scheme version');
      if (v.archived_at) throw conflict('archived', 'That grading scheme is archived');
    }
    if (b.templateId) {
      const t = await trx
        .selectFrom('app.report_card_template')
        .select('id')
        .where('id', '=', b.templateId)
        .executeTakeFirst();
      if (!t) throw notFound('Report-card template');
    }
    if (b.assessments) {
      const ids = b.assessments.map((a) => a.assessmentId);
      if (new Set(ids).size !== ids.length)
        throw badRequest('duplicate_assessment', 'An assessment appears twice');
      const rows = await trx
        .selectFrom('app.assessment')
        .select(['id', 'group_id', 'academic_year_id'])
        .where('id', 'in', ids)
        .execute();
      if (rows.length !== ids.length) throw notFound('Assessment');
      const related = new Set([
        ...tree.chain(groupId).map((g) => g.id),
        ...tree.descendants(groupId),
      ]);
      for (const a of rows) {
        if (a.academic_year_id !== yearId)
          throw badRequest(
            'assessment_other_year',
            'Every assessment must be in the same academic year',
          );
        if (!related.has(a.group_id))
          throw badRequest('assessment_other_group', 'An assessment belongs to a different class');
      }
    }
  }

  private async replaceWeights(
    trx: TenantTrx,
    tenantId: string,
    setId: string,
    list: { assessmentId: string; weight: number }[],
  ) {
    await trx.deleteFrom('app.result_set_assessment').where('result_set_id', '=', setId).execute();
    await trx
      .insertInto('app.result_set_assessment')
      .values(
        list.map((a) => ({
          tenant_id: tenantId,
          result_set_id: setId,
          assessment_id: a.assessmentId,
          weight: a.weight,
        })),
      )
      .execute();
  }

  private async detail(ctx: RequestContext, trx: TenantTrx, tree: GroupTree, s: SetRow) {
    const target = this.target(tree, s.group_id);
    const weights = await trx
      .selectFrom('app.result_set_assessment as w')
      .innerJoin('app.assessment as a', 'a.id', 'w.assessment_id')
      .select(['a.id', 'a.name', 'a.kind', 'a.group_id', 'w.weight'])
      .where('w.result_set_id', '=', s.id)
      .orderBy('a.starts_on')
      .execute();
    const version = await trx
      .selectFrom('app.grading_scheme_version as v')
      .innerJoin('app.grading_scheme as g', 'g.id', 'v.scheme_id')
      .select(['v.id', 'v.version', 'v.rules', 'g.id as scheme_id', 'g.name'])
      .where('v.id', '=', s.scheme_version_id)
      .executeTakeFirstOrThrow();
    const latest = await trx
      .selectFrom('app.grading_scheme_version')
      .select(['id', 'version'])
      .where('scheme_id', '=', version.scheme_id)
      .orderBy('version', 'desc')
      .executeTakeFirstOrThrow();
    const job = await trx
      .selectFrom('app.data_job')
      .select(['id', 'kind', 'status', 'error', 'result', 'created_at', 'finished_at'])
      .where('kind', 'in', ['results_compute', 'report_cards'])
      .where(sql<boolean>`params ->> 'resultSetId' = ${s.id}`)
      .orderBy('created_at', 'desc')
      .executeTakeFirst();
    const outcomes = s.revision
      ? await trx
          .selectFrom('app.result')
          .select(['outcome', (eb) => eb.fn.countAll<string>().as('n')])
          .where('result_set_id', '=', s.id)
          .where('revision', '=', s.revision)
          .groupBy('outcome')
          .execute()
      : [];
    const signoffs = s.revision
      ? await trx
          .selectFrom('app.result_signoff')
          .select(['kind', 'group_id', 'signer_name', 'signed_at'])
          .where('result_set_id', '=', s.id)
          .where('revision', '=', s.revision)
          .execute()
      : [];
    const sheetGroups = await this.svc.sheetGroups(trx, tree, s.group_id);
    const holds = await trx
      .selectFrom('app.result_hold')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('result_set_id', '=', s.id)
      .executeTakeFirstOrThrow();
    const setting = await trx
      .selectFrom('app.result_setting')
      .select('hold_for_fee_dues')
      .executeTakeFirst();
    const blockers = await this.blockers(trx, tree, s);
    const principal = signoffs.find((x) => x.kind === 'principal');
    const canCompute = this.authz.can(ctx, P.COMPUTE, target);
    return {
      id: s.id,
      name: s.name,
      groupId: s.group_id,
      groupName: tree.displayName(s.group_id),
      academicYearId: s.academic_year_id,
      termId: s.term_id,
      status: s.status,
      revision: s.revision,
      publishedRevision: s.published_revision,
      stale: s.stale,
      computedAt: s.computed_at,
      publishedAt: s.published_at,
      rankScope: s.rank_scope,
      showPercentile: s.show_percentile,
      templateId: s.template_id,
      scheme: {
        id: version.scheme_id,
        name: version.name,
        versionId: version.id,
        version: version.version,
        latestVersionId: latest.id,
        latestVersion: latest.version,
        rules: version.rules,
      },
      assessments: weights.map((w) => ({
        id: w.id,
        name: w.name,
        kind: w.kind,
        groupName: tree.displayName(w.group_id),
        weight: Number(w.weight),
      })),
      job: job
        ? {
            id: job.id,
            kind: job.kind,
            status: job.status,
            error: job.error,
            result: job.result,
            createdAt: job.created_at,
            finishedAt: job.finished_at,
          }
        : null,
      outcomes: Object.fromEntries(outcomes.map((o) => [o.outcome, Number(o.n)])),
      sections: sheetGroups.map((g) => {
        const c = signoffs.find((x) => x.kind === 'class' && x.group_id === g);
        return {
          groupId: g,
          groupName: tree.displayName(g),
          classSigned: c ? { name: c.signer_name, at: c.signed_at } : null,
          canSign:
            s.status === 'computed' &&
            !s.stale &&
            !c &&
            this.authz.can(ctx, P.SIGN_CLASS, this.target(tree, g)),
        };
      }),
      principalSigned: principal ? { name: principal.signer_name, at: principal.signed_at } : null,
      holds: Number(holds.n),
      holdForFeeDues: setting?.hold_for_fee_dues ?? false,
      blockers,
      can: {
        edit: canCompute && s.status !== 'computing' && s.status !== 'publishing',
        compute: canCompute && s.status !== 'computing' && s.status !== 'publishing',
        signPrincipal:
          s.status === 'computed' &&
          !s.stale &&
          !principal &&
          this.authz.can(ctx, P.SIGN_PRINCIPAL, target),
        publish: blockers.length === 0 && this.authz.can(ctx, P.PUBLISH, target),
        hold: this.mayHold(ctx, tree, s.group_id),
        analytics:
          this.authz.hasFeature(ctx, 'analytics') && this.authz.can(ctx, P.ANALYTICS, target),
      },
    };
  }
}

import { Body, Controller, Get, Param, Patch, Post } from '@nestjs/common';
import { sql } from 'kysely';
import { z } from '@edusaas/config';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../authz/authorization.service';
import { RequirePermission } from '../authz/decorators';
import { badRequest, conflict, notFound } from '../common/errors';
import {
  Ctx,
  requireMember,
  requireSession,
  requireTenant,
  type RequestContext,
} from '../common/request-context';
import { optText, text } from '../common/tenant-data';
import { parse, uuid } from '../common/validation';
import { ensurePeopleDefaults } from '../people/defaults';
import { PeopleService } from '../people/people.service';
import { TenantDb, type TenantTrx } from '../tenancy/tenant-db.service';

const MANAGE = 'consent.manage';
const GIVE = 'consent.give';

interface Latest {
  purpose_id: string;
  student_id: string;
  status: 'given' | 'refused' | 'withdrawn';
  purpose_version: number;
  given_by_name: string;
  method: string;
  at: Date;
}

/** The latest record per student and purpose is the current state (records are append-only). */
async function latest(trx: TenantTrx, studentIds: string[]): Promise<Latest[]> {
  if (!studentIds.length) return [];
  const { rows } = await sql<Latest>`
    select distinct on (student_id, purpose_id)
           purpose_id, student_id, status, purpose_version, given_by_name, method, at
      from app.consent_record
     where student_id in (${sql.join(studentIds)})
     order by student_id, purpose_id, at desc, id desc`.execute(trx);
  return rows;
}

/**
 * Consent purposes and records (Q10, ADR 0007 §9). The organisation is the data
 * fiduciary and asks; we keep an append-only record of every answer, who gave it,
 * how, and against which version of the wording.
 */
@Controller('v1')
export class ConsentController {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly people: PeopleService,
  ) {}

  @Get('consent/purposes')
  @RequirePermission(MANAGE)
  async purposes(@Ctx() ctx: RequestContext) {
    return this.db.run(ctx, async (trx) => {
      await ensurePeopleDefaults(trx, requireTenant(ctx).tenantId);
      return this.purposeList(trx, true);
    });
  }

  @Post('consent/purposes')
  @RequirePermission(MANAGE)
  async createPurpose(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    this.authz.authorize(ctx, MANAGE, {});
    const b = parse(
      z.object({
        key: z.string().regex(/^[a-z0-9_]{2,60}$/, 'Lower-case letters, digits and _'),
        title: text(200),
        description: text(4000),
        required: z.boolean().default(false),
      }),
      body,
    );
    return this.db.run(ctx, async (trx) => {
      const row = await trx
        .insertInto('app.consent_purpose')
        .values({ tenant_id: requireTenant(ctx).tenantId, ...b })
        .returning('id')
        .executeTakeFirstOrThrow()
        .catch((e: { code?: string }) => {
          if (e.code === '23505')
            throw conflict('duplicate', 'A purpose with this key already exists');
          throw e;
        });
      await this.audit.record(
        trx,
        ctx,
        'consent_purpose.created',
        { type: 'consent_purpose', id: row.id },
        { key: b.key },
      );
      return row;
    });
  }

  /** Changing the wording makes a new version: earlier answers then show as given to an older text. */
  @Patch('consent/purposes/:purposeId')
  @RequirePermission(MANAGE)
  async updatePurpose(
    @Param('purposeId') purposeId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    this.authz.authorize(ctx, MANAGE, {});
    const id = parse(uuid, purposeId);
    const b = parse(
      z.object({
        title: text(200).optional(),
        description: text(4000).optional(),
        required: z.boolean().optional(),
        archived: z.boolean().optional(),
      }),
      body,
    );
    return this.db.run(ctx, async (trx) => {
      const p = await trx
        .selectFrom('app.consent_purpose')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst();
      if (!p) throw notFound('Purpose');
      const reworded =
        (b.title !== undefined && b.title !== p.title) ||
        (b.description !== undefined && b.description !== p.description);
      await trx
        .updateTable('app.consent_purpose')
        .set({
          ...(b.title ? { title: b.title } : {}),
          ...(b.description ? { description: b.description } : {}),
          ...(b.required !== undefined ? { required: b.required } : {}),
          ...(b.archived !== undefined ? { archived_at: b.archived ? new Date() : null } : {}),
          ...(reworded ? { version: p.version + 1 } : {}),
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      await this.audit.record(
        trx,
        ctx,
        'consent_purpose.updated',
        { type: 'consent_purpose', id },
        {
          fields: Object.keys(b),
          version: reworded ? p.version + 1 : p.version,
        },
      );
      return { id, version: reworded ? p.version + 1 : p.version };
    });
  }

  @Get('students/:studentId/consents')
  @RequirePermission('students.view')
  async forStudent(@Param('studentId') studentId: string, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, studentId);
    return this.db.run(ctx, async (trx) => {
      await this.people.student(ctx, trx, id, 'students.view');
      await ensurePeopleDefaults(trx, requireTenant(ctx).tenantId);
      const purposes = await this.purposeList(trx, false);
      const state = await latest(trx, [id]);
      const history = await trx
        .selectFrom('app.consent_record as c')
        .innerJoin('app.consent_purpose as p', 'p.id', 'c.purpose_id')
        .select([
          'c.id',
          'p.title',
          'c.status',
          'c.purpose_version',
          'c.given_by_name',
          'c.relationship',
          'c.method',
          'c.note',
          'c.at',
        ])
        .where('c.student_id', '=', id)
        .orderBy('c.at', 'desc')
        .limit(200)
        .execute();
      return {
        purposes: purposes.map((p) =>
          this.withState(
            p,
            state.find((s) => s.purpose_id === p.id),
          ),
        ),
        history: history.map((h) => ({
          id: h.id,
          purpose: h.title,
          status: h.status,
          version: h.purpose_version,
          givenBy: h.given_by_name,
          relationship: h.relationship,
          method: h.method,
          note: h.note,
          at: h.at,
        })),
      };
    });
  }

  /** Staff record an answer given on paper or in person. */
  @Post('students/:studentId/consents')
  @RequirePermission(MANAGE)
  async record(
    @Param('studentId') studentId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, studentId);
    const b = parse(
      z.object({
        purposeId: uuid,
        status: z.enum(['given', 'refused', 'withdrawn']),
        givenByName: text(200),
        relationship: z.enum([
          'mother',
          'father',
          'guardian',
          'grandparent',
          'sibling',
          'self',
          'other',
        ]),
        method: z.enum(['paper', 'verbal']),
        evidenceDocumentId: uuid.optional(),
        note: optText(1000),
      }),
      body,
    );
    return this.db.run(ctx, async (trx) => {
      await this.people.student(ctx, trx, id, MANAGE);
      if (b.evidenceDocumentId) {
        const d = await trx
          .selectFrom('app.document')
          .select('student_id')
          .where('id', '=', b.evidenceDocumentId)
          .where('deleted_at', 'is', null)
          .executeTakeFirst();
        if (!d || d.student_id !== id)
          throw badRequest(
            'invalid_document',
            "The evidence must be one of this student's documents",
          );
      }
      return this.write(trx, ctx, id, b.purposeId, b.status, {
        given_by_name: b.givenByName,
        relationship: b.relationship,
        given_by_membership_id: null,
        method: b.method,
        evidence_document_id: b.evidenceDocumentId ?? null,
        note: b.note,
      });
    });
  }

  /** For parents (their children) and students (themselves): what is being asked, and their answers. */
  @Get('consent/mine')
  @RequirePermission(GIVE)
  async mine(@Ctx() ctx: RequestContext) {
    return this.db.run(ctx, async (trx) => {
      const students = await this.myStudents(ctx, trx);
      if (!students.length) return { students: [] };
      await ensurePeopleDefaults(trx, requireTenant(ctx).tenantId);
      const purposes = await this.purposeList(trx, false);
      const state = await latest(
        trx,
        students.map((s) => s.id),
      );
      return {
        students: students.map((s) => ({
          id: s.id,
          fullName: s.full_name,
          purposes: purposes.map((p) =>
            this.withState(
              p,
              state.find((x) => x.student_id === s.id && x.purpose_id === p.id),
            ),
          ),
        })),
      };
    });
  }

  @Post('consent/mine')
  @RequirePermission(GIVE)
  async answer(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      z.object({
        studentId: uuid,
        purposeId: uuid,
        status: z.enum(['given', 'refused', 'withdrawn']),
      }),
      body,
    );
    return this.db.run(ctx, async (trx) => {
      const mine = (await this.myStudents(ctx, trx)).find((s) => s.id === b.studentId);
      if (!mine) throw notFound('Student');
      await this.people.student(ctx, trx, b.studentId, GIVE);
      const me = await trx
        .selectFrom('identity.user_account')
        .select('display_name')
        .where('id', '=', requireSession(ctx).userId)
        .executeTakeFirstOrThrow();
      return this.write(trx, ctx, b.studentId, b.purposeId, b.status, {
        given_by_name: me.display_name,
        relationship: mine.relationship,
        given_by_membership_id: requireMember(ctx).membershipId,
        method: 'online',
        evidence_document_id: null,
        note: null,
      });
    });
  }

  private async write(
    trx: TenantTrx,
    ctx: RequestContext,
    studentId: string,
    purposeId: string,
    status: 'given' | 'refused' | 'withdrawn',
    who: {
      given_by_name: string;
      relationship: 'mother' | 'father' | 'guardian' | 'grandparent' | 'sibling' | 'self' | 'other';
      given_by_membership_id: string | null;
      method: 'online' | 'paper' | 'verbal';
      evidence_document_id: string | null;
      note: string | null;
    },
  ) {
    const p = await trx
      .selectFrom('app.consent_purpose')
      .select(['id', 'version', 'archived_at'])
      .where('id', '=', purposeId)
      .executeTakeFirst();
    if (!p || p.archived_at) throw notFound('Purpose');
    const [current] = (await latest(trx, [studentId])).filter((l) => l.purpose_id === purposeId);
    if (status === 'withdrawn' && current?.status !== 'given')
      throw conflict('not_given', 'Consent can only be withdrawn after it was given');
    const row = await trx
      .insertInto('app.consent_record')
      .values({
        tenant_id: requireTenant(ctx).tenantId,
        purpose_id: purposeId,
        purpose_version: p.version,
        student_id: studentId,
        status,
        ...who,
        recorded_by_user_id: requireSession(ctx).userId,
        at: new Date(),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await this.audit.record(
      trx,
      ctx,
      `consent.${status}`,
      { type: 'student', id: studentId },
      {
        purposeId,
        version: p.version,
        method: who.method,
      },
    );
    return { id: row.id, status, version: p.version };
  }

  /** The caller's own student record and their linked children, with how they are related. */
  private async myStudents(ctx: RequestContext, trx: TenantTrx) {
    const m = requireMember(ctx).membershipId;
    const own = await trx
      .selectFrom('app.student')
      .select(['id', 'full_name', sql<'self'>`'self'`.as('relationship')])
      .where('membership_id', '=', m)
      .execute();
    const kids = await trx
      .selectFrom('app.guardian_link as gl')
      .innerJoin('app.student as s', 's.id', 'gl.student_id')
      .select(['s.id', 's.full_name', 'gl.relationship'])
      .where('gl.guardian_membership_id', '=', m)
      .where('s.status', '=', 'active')
      .execute();
    const rel = (r: string) =>
      (['mother', 'father', 'guardian', 'grandparent', 'sibling', 'other'].includes(r)
        ? r
        : 'guardian') as 'mother' | 'father' | 'guardian' | 'grandparent' | 'sibling' | 'other';
    return [
      ...own.map((s) => ({ ...s, relationship: 'self' as const })),
      ...kids.map((k) => ({ ...k, relationship: rel(k.relationship) })),
    ];
  }

  private async purposeList(trx: TenantTrx, includeArchived: boolean) {
    let q = trx
      .selectFrom('app.consent_purpose')
      .select(['id', 'key', 'title', 'description', 'version', 'required', 'archived_at'])
      .orderBy('created_at');
    if (!includeArchived) q = q.where('archived_at', 'is', null);
    return (await q.execute()).map((p) => ({
      id: p.id,
      key: p.key,
      title: p.title,
      description: p.description,
      version: p.version,
      required: p.required,
      archived: !!p.archived_at,
    }));
  }

  private withState(
    p: { id: string; version: number } & Record<string, unknown>,
    s: Latest | undefined,
  ) {
    return {
      ...p,
      status: s?.status ?? 'pending',
      answeredVersion: s?.purpose_version ?? null,
      outdated: !!s && s.status === 'given' && s.purpose_version < p.version,
      givenBy: s?.given_by_name ?? null,
      method: s?.method ?? null,
      at: s?.at ?? null,
    };
  }
}

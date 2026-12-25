import { Body, Controller, Get, Param, Patch, Post } from '@nestjs/common';
import { z } from '@edusaas/config';
import type { CertificateKind } from '@edusaas/db';
import { type CertificateValues, renderCertificate, unknownPlaceholders } from '@edusaas/domain';
import { scanCode } from '../attendance/scan-code';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../authz/authorization.service';
import { RequirePermission } from '../authz/decorators';
import { badRequest, conflict, notFound } from '../common/errors';
import {
  Ctx,
  requireSession,
  requireTenant,
  type RequestContext,
  type TenantInfo,
} from '../common/request-context';
import { isoDate, nextCounter, optText, text, todayIn } from '../common/tenant-data';
import { parse, uuid } from '../common/validation';
import { ensurePeopleDefaults } from '../people/defaults';
import { PeopleService } from '../people/people.service';
import { TenantDb } from '../tenancy/tenant-db.service';

const KINDS = ['id_card', 'transfer_certificate', 'bonafide', 'custom'] as const;
const PREFIX: Record<CertificateKind, string> = {
  id_card: 'ID',
  transfer_certificate: 'TC',
  bonafide: 'BC',
  custom: 'CR',
};
const ISSUE = 'documents.issue';

const templateBody = z
  .string()
  .min(1)
  .max(20000)
  .refine((b) => unknownPlaceholders(b).length === 0, {
    message: 'The template uses a placeholder we do not know',
  });

/** Formats a stored date the way the organisation's country writes it. */
function longDate(iso: string | null | undefined, t: TenantInfo): string {
  if (!iso) return '';
  return new Intl.DateTimeFormat(t.country === 'US' ? 'en-US' : 'en-IN', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(`${iso}T00:00:00Z`));
}

/**
 * ID cards, transfer certificates and bonafide certificates from templates (ADR 0007 §8).
 * An issued certificate keeps its template text and values, so it reads the same later
 * even after the template or the student record changes.
 */
@Controller('v1')
export class CertificatesController {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly people: PeopleService,
  ) {}

  @Get('certificate-templates')
  @RequirePermission(ISSUE)
  async templates(@Ctx() ctx: RequestContext) {
    const tenant = requireTenant(ctx);
    return this.db.run(ctx, async (trx) => {
      await ensurePeopleDefaults(trx, tenant.tenantId);
      const rows = await trx
        .selectFrom('app.certificate_template')
        .select(['id', 'kind', 'name', 'title', 'body', 'archived_at', 'updated_at'])
        .orderBy('kind')
        .orderBy('name')
        .execute();
      return rows.map((r) => ({
        id: r.id,
        kind: r.kind,
        name: r.name,
        title: r.title,
        body: r.body,
        archived: !!r.archived_at,
        updatedAt: r.updated_at,
      }));
    });
  }

  @Post('certificate-templates')
  @RequirePermission(ISSUE)
  async createTemplate(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    this.authz.authorize(ctx, ISSUE, {});
    const b = parse(
      z.object({ kind: z.enum(KINDS), name: text(120), title: text(200), body: templateBody }),
      body,
    );
    return this.db.run(ctx, async (trx) => {
      const row = await trx
        .insertInto('app.certificate_template')
        .values({ tenant_id: requireTenant(ctx).tenantId, ...b })
        .returning('id')
        .executeTakeFirstOrThrow()
        .catch((e: { code?: string }) => {
          if (e.code === '23505')
            throw conflict('duplicate', 'A template with this name already exists');
          throw e;
        });
      await this.audit.record(trx, ctx, 'certificate_template.created', {
        type: 'certificate_template',
        id: row.id,
      });
      return row;
    });
  }

  @Patch('certificate-templates/:templateId')
  @RequirePermission(ISSUE)
  async updateTemplate(
    @Param('templateId') templateId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    this.authz.authorize(ctx, ISSUE, {});
    const id = parse(uuid, templateId);
    const b = parse(
      z.object({
        name: text(120).optional(),
        title: text(200).optional(),
        body: templateBody.optional(),
        archived: z.boolean().optional(),
      }),
      body,
    );
    return this.db.run(ctx, async (trx) => {
      const r = await trx
        .updateTable('app.certificate_template')
        .set({
          ...(b.name ? { name: b.name } : {}),
          ...(b.title ? { title: b.title } : {}),
          ...(b.body ? { body: b.body } : {}),
          ...(b.archived !== undefined ? { archived_at: b.archived ? new Date() : null } : {}),
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .executeTakeFirst()
        .catch((e: { code?: string }) => {
          if (e.code === '23505')
            throw conflict('duplicate', 'A template with this name already exists');
          throw e;
        });
      if (!r.numUpdatedRows) throw notFound('Template');
      await this.audit.record(
        trx,
        ctx,
        'certificate_template.updated',
        { type: 'certificate_template', id },
        { fields: Object.keys(b) },
      );
      return { id };
    });
  }

  /** Issues a certificate or ID card for a student. A transfer certificate also records that the student left. */
  @Post('students/:studentId/certificates')
  @RequirePermission(ISSUE)
  async issue(
    @Param('studentId') studentId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const tenant = requireTenant(ctx);
    const id = parse(uuid, studentId);
    const b = parse(
      z.object({
        templateId: uuid,
        reason: optText(300),
        conduct: optText(100),
        leavingDate: isoDate.optional(),
      }),
      body,
    );
    return this.db.run(ctx, async (trx) => {
      const { student: s, tree } = await this.people.student(ctx, trx, id, ISSUE);
      const tpl = await trx
        .selectFrom('app.certificate_template')
        .selectAll()
        .where('id', '=', b.templateId)
        .where('archived_at', 'is', null)
        .executeTakeFirst();
      if (!tpl) throw notFound('Template');
      if (tpl.kind === 'transfer_certificate' && !b.reason)
        throw badRequest('reason_required', 'Give the reason for leaving');
      const branch = await trx
        .selectFrom('app.branch')
        .select(['name', 'address'])
        .where('id', '=', s.branch_id)
        .executeTakeFirstOrThrow();
      const year = await trx
        .selectFrom('app.academic_year')
        .select('name')
        .where('is_current', '=', true)
        .executeTakeFirst();
      const guardian = await trx
        .selectFrom('app.student_guardian as sg')
        .innerJoin('app.guardian as g', 'g.id', 'sg.guardian_id')
        .select(['g.full_name', 'g.phone'])
        .where('sg.student_id', '=', id)
        .orderBy('sg.is_primary', 'desc')
        .executeTakeFirst();
      const today = todayIn(tenant.timezone);
      const leaving = b.leavingDate ?? s.left_on ?? today;
      const serial = `${PREFIX[tpl.kind]}-${String(await nextCounter(trx, `certificate:${tpl.kind}`)).padStart(4, '0')}`;
      const values: CertificateValues = {
        'organisation.name': tenant.name,
        'branch.name': branch.name,
        'branch.address': branch.address ?? '',
        'student.name': s.full_name,
        'student.admissionNo': s.admission_no ?? '',
        'student.rollNo': s.roll_no ?? '',
        'student.dateOfBirth': longDate(s.date_of_birth, tenant),
        'student.gender': s.gender ?? '',
        'student.admittedOn': longDate(s.admitted_on, tenant),
        'student.bloodGroup': s.blood_group ?? '',
        'student.phone': s.phone ?? '',
        'student.address': s.address ?? '',
        group: tree.displayName(s.group_id),
        academicYear: year?.name ?? '',
        'guardian.name': guardian?.full_name ?? '',
        'guardian.phone': guardian?.phone ?? '',
        serial,
        issuedOn: longDate(today, tenant),
        reason: b.reason ?? '',
        leavingDate: tpl.kind === 'transfer_certificate' ? longDate(leaving, tenant) : '',
        conduct: b.conduct ?? (tpl.kind === 'transfer_certificate' ? 'Good' : ''),
      };
      const row = await trx
        .insertInto('app.issued_certificate')
        .values({
          tenant_id: tenant.tenantId,
          template_id: tpl.id,
          kind: tpl.kind,
          serial,
          student_id: id,
          title: tpl.title,
          body: tpl.body,
          data: JSON.stringify(values) as never,
          issued_by_user_id: requireSession(ctx).userId,
          issued_at: new Date(),
        })
        .returning('id')
        .executeTakeFirstOrThrow()
        .catch((e: { code?: string }) => {
          if (e.code === '23505')
            throw conflict(
              'already_issued',
              'This student already has a transfer certificate. Revoke it to issue a new one',
            );
          throw e;
        });
      if (tpl.kind === 'transfer_certificate') {
        await trx
          .updateTable('app.student')
          .set({
            status: 'transferred',
            left_on: leaving,
            leaving_reason: b.reason ?? null,
            updated_at: new Date(),
          })
          .where('id', '=', id)
          .execute();
        await trx
          .updateTable('app.student_enrolment')
          .set({ status: 'transferred', ended_on: leaving })
          .where('student_id', '=', id)
          .where('status', '=', 'active')
          .execute();
      }
      await this.audit.record(
        trx,
        ctx,
        'certificate.issued',
        { type: 'issued_certificate', id: row.id },
        {
          kind: tpl.kind,
          serial,
          studentId: id,
        },
      );
      return { id: row.id, serial };
    });
  }

  /** The certificate as blocks for the print view. Needs students.view on its student. */
  @Get('certificates/:certificateId')
  async get(@Param('certificateId') certificateId: string, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, certificateId);
    return this.db.run(ctx, async (trx) => {
      const c = await trx
        .selectFrom('app.issued_certificate')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst();
      if (!c) throw notFound('Certificate');
      await this.people.student(ctx, trx, c.student_id, 'students.view');
      // ID cards carry a code that attendance scan mode reads (ADR 0008 §7).
      const scan =
        c.kind === 'id_card' && !c.revoked_at
          ? scanCode(
              (
                await trx
                  .selectFrom('app.tenant')
                  .select('scan_secret')
                  .where('tenant_id', '=', requireTenant(ctx).tenantId)
                  .executeTakeFirstOrThrow()
              ).scan_secret,
              c.student_id,
            )
          : null;
      return {
        id: c.id,
        kind: c.kind,
        scanCode: scan,
        serial: c.serial,
        title: c.title,
        studentId: c.student_id,
        blocks: renderCertificate(c.body, c.data as CertificateValues),
        issuedAt: c.issued_at,
        revokedAt: c.revoked_at,
        revokeReason: c.revoke_reason,
      };
    });
  }

  @Post('certificates/:certificateId/revoke')
  @RequirePermission(ISSUE)
  async revoke(
    @Param('certificateId') certificateId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, certificateId);
    const { reason } = parse(z.object({ reason: text(500) }), body);
    return this.db.run(ctx, async (trx) => {
      const c = await trx
        .selectFrom('app.issued_certificate')
        .select(['student_id', 'revoked_at'])
        .where('id', '=', id)
        .executeTakeFirst();
      if (!c) throw notFound('Certificate');
      await this.people.student(ctx, trx, c.student_id, ISSUE);
      if (c.revoked_at) throw conflict('already_revoked', 'This certificate is already revoked');
      await trx
        .updateTable('app.issued_certificate')
        .set({ revoked_at: new Date(), revoke_reason: reason })
        .where('id', '=', id)
        .execute();
      await this.audit.record(
        trx,
        ctx,
        'certificate.revoked',
        { type: 'issued_certificate', id },
        { reason },
      );
      return { id };
    });
  }
}

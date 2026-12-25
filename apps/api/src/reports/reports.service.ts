import { Inject, Injectable, Logger } from '@nestjs/common';
import { csvLine, renderTablePdf, writeXlsx } from '@edusaas/data-jobs';
import type { ReportFormat } from '@edusaas/db';
import { nextRunAt } from '@edusaas/domain';
import { AuthorizationService } from '../authz/authorization.service';
import type { RequestContext, SessionInfo } from '../common/request-context';
import { MESSAGE_SENDER, type MessageSender } from '../infra/message-sender';
import { NotificationsService } from '../notifications/notifications.service';
import { PeopleService } from '../people/people.service';
import { TenantDb, type TenantTrx } from '../tenancy/tenant-db.service';
import { TenantResolver } from '../tenancy/tenant-resolver.service';
import { type ReportDef, type ReportParams, reportParams, todayIn } from './catalogue';

export interface RenderedReport {
  filename: string;
  contentType: string;
  content: Uint8Array;
  rows: number;
}

const TYPES: Record<ReportFormat, string> = {
  pdf: 'application/pdf',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  csv: 'text/csv; charset=utf-8',
};

/** Runs reports in a format, and runs due schedules with the owner's grants (ADR 0011 §12). */
@Injectable()
export class ReportsService {
  private readonly log = new Logger('Reports');

  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly people: PeopleService,
    private readonly notifications: NotificationsService,
    private readonly tenants: TenantResolver,
    @Inject(MESSAGE_SENDER) private readonly sender: MessageSender,
  ) {}

  /** Plan, subscription and the caller's grants allow this report somewhere. */
  allowed(ctx: RequestContext, def: ReportDef) {
    try {
      this.authz.checkEntitlement(ctx.tenant!, def.permission);
      this.authz.checkEntitlement(ctx.tenant!, 'reports.view');
    } catch {
      return false;
    }
    return (
      this.authz.holdsAnywhere(ctx, 'reports.view') && this.authz.holdsAnywhere(ctx, def.permission)
    );
  }

  async data(ctx: RequestContext, def: ReportDef, params: ReportParams) {
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      return def.run(
        { ctx, trx, tree, authz: this.authz, people: this.people, today: todayIn(ctx) },
        params,
      );
    });
  }

  async render(
    ctx: RequestContext,
    def: ReportDef,
    params: ReportParams,
    format: ReportFormat,
  ): Promise<RenderedReport> {
    const out = await this.data(ctx, def, params);
    const tenant = ctx.tenant!;
    const stamp = todayIn(ctx);
    const base = `${def.key}-${stamp}`;
    let content: Uint8Array;
    if (format === 'pdf') {
      const generatedAt = new Intl.DateTimeFormat('en-GB', {
        timeZone: tenant.timezone,
        dateStyle: 'medium',
        timeStyle: 'short',
      }).format(new Date());
      content = await renderTablePdf({
        organisation: tenant.name,
        title: def.title,
        subtitle: out.subtitle,
        generatedAt: `Generated ${generatedAt}`,
        rows: out.rows,
        numeric: out.numeric,
      });
    } else if (format === 'xlsx') {
      content = writeXlsx(
        out.rows.map((r) => r.map((c) => (c === null || c === undefined ? '' : String(c)))),
      );
    } else {
      content = new TextEncoder().encode(`\ufeff${out.rows.map((r) => csvLine(r)).join('')}`);
    }
    return {
      filename: `${base}.${format}`,
      contentType: TYPES[format],
      content,
      rows: Math.max(0, out.rows.length - 1),
    };
  }

  /** Members who may receive a report: active, with an account email, holding its permissions. */
  async recipientOptions(trx: TenantTrx, def: ReportDef) {
    const [a, b] = await Promise.all([
      this.notifications.holders(trx, 'reports.view'),
      this.notifications.holders(trx, def.permission),
    ]);
    const ids = a.filter((x) => b.includes(x));
    if (!ids.length) return [];
    return trx
      .selectFrom('app.membership as m')
      .innerJoin('identity.user_account as u', 'u.id', 'm.user_id')
      .select(['m.id as membershipId', 'u.display_name as name', 'u.email'])
      .where('m.id', 'in', ids)
      .where('m.status', '=', 'active')
      .where('u.email', 'is not', null)
      .orderBy('u.display_name')
      .execute();
  }

  // ---------------------------------------------------------------- schedules

  /** A member's context as a request would build it, for work done on their behalf. */
  private async actingAs(tenantId: string, userId: string): Promise<RequestContext | null> {
    const tenant = await this.tenants.byId(tenantId);
    if (!tenant) return null;
    const session: SessionInfo = {
      sessionId: 'scheduled-report',
      userId,
      personId: userId,
      amr: [],
      mfaSatisfied: true,
      isHomeRegion: true,
      viaCookie: false,
    };
    const member = await this.authz.loadMember(tenant, session);
    if (!member) return null;
    return { ip: null, userAgent: 'scheduled-report', tenant, session, member };
  }

  /** Runs this tenant's due schedules, oldest first. Returns how many ran. */
  async runDue(tenantId: string, defs: readonly ReportDef[], now = new Date()): Promise<number> {
    const due = await this.db.runAsSystem(tenantId, (trx) =>
      trx
        .selectFrom('app.report_schedule')
        .selectAll()
        .where('status', '=', 'active')
        .where('next_run_at', '<=', now)
        .orderBy('next_run_at')
        .limit(20)
        .execute(),
    );
    let ran = 0;
    for (const s of due) {
      // Claim it: move next_run_at on first, so two instances never send twice.
      const tenant = await this.tenants.byId(tenantId);
      if (!tenant) return ran;
      const next = nextRunAt(
        { frequency: s.frequency, weekday: s.weekday, monthDay: s.month_day, hour: s.hour },
        now,
        tenant.timezone,
      );
      const claimed = await this.db.runAsSystem(tenantId, (trx) =>
        trx
          .updateTable('app.report_schedule')
          .set({ next_run_at: next, last_run_at: now })
          .where('id', '=', s.id)
          .where('next_run_at', '=', s.next_run_at)
          .executeTakeFirst(),
      );
      if (!claimed.numUpdatedRows) continue;
      ran += 1;
      await this.runOne(tenantId, s, defs).catch((e: Error) =>
        this.log.error(`schedule ${s.id}: ${e.message}`),
      );
    }
    return ran;
  }

  private async runOne(
    tenantId: string,
    s: {
      id: string;
      report_key: string;
      params: Record<string, string>;
      format: ReportFormat;
      recipients: string[];
      owner_user_id: string;
      owner_membership_id: string;
    },
    defs: readonly ReportDef[],
  ) {
    const started = new Date();
    const def = defs.find((d) => d.key === s.report_key);
    const ctx = await this.actingAs(tenantId, s.owner_user_id);
    const record = (
      status: 'sent' | 'failed' | 'paused',
      extra: { rows?: number; recipients?: number; error?: string },
    ) =>
      this.db.runAsSystem(tenantId, (trx) =>
        trx
          .insertInto('app.report_run')
          .values({
            tenant_id: tenantId,
            schedule_id: s.id,
            started_at: started,
            finished_at: new Date(),
            status,
            rows: extra.rows ?? null,
            recipients: extra.recipients ?? null,
            error: extra.error ?? null,
          })
          .execute(),
      );

    if (!def || !ctx || !this.allowed(ctx, def)) {
      const reason = !def
        ? 'The report no longer exists.'
        : 'You no longer have access to this report.';
      await this.db.runAsSystem(tenantId, async (trx) => {
        await trx
          .updateTable('app.report_schedule')
          .set({ status: 'paused', paused_reason: reason })
          .where('id', '=', s.id)
          .execute();
        await this.notifications.queueForMembers(trx, tenantId, [
          {
            membershipId: s.owner_membership_id,
            kind: 'report_paused',
            params: { report: def?.title ?? s.report_key, reason },
            dedupeKey: `report_paused:${s.id}:${started.toISOString()}`,
            channels: ['in_app', 'email'],
          },
        ]);
      });
      this.notifications.kick(tenantId);
      await record('paused', { error: reason });
      return;
    }

    try {
      const params = reportParams.parse(s.params);
      const file = await this.render(ctx, def, params, s.format);
      // Recipients who still hold the report's permissions, at their account email.
      const emails = await this.db.runAsSystem(tenantId, async (trx) => {
        const ok = await this.recipientOptions(trx, def);
        return ok.filter((r) => s.recipients.includes(r.membershipId)).map((r) => r.email!);
      });
      const generated = new Intl.DateTimeFormat('en-GB', {
        timeZone: ctx.tenant!.timezone,
        dateStyle: 'medium',
        timeStyle: 'short',
      }).format(started);
      const owner =
        (
          await this.db.runAsSystem(tenantId, (trx) =>
            trx
              .selectFrom('identity.user_account')
              .select('display_name')
              .where('id', '=', s.owner_user_id)
              .executeTakeFirst(),
          )
        )?.display_name ?? 'a colleague';
      let sent = 0;
      for (const to of emails) {
        await this.sender.send({
          channel: 'email',
          to,
          template: 'scheduled_report',
          params: { report: def.title, organisation: ctx.tenant!.name, generated, owner },
          attachments: [
            {
              filename: file.filename,
              contentType: file.contentType.split(';')[0]!,
              content: file.content,
            },
          ],
        });
        sent += 1;
      }
      await record(sent ? 'sent' : 'failed', {
        rows: file.rows,
        recipients: sent,
        error: sent ? undefined : 'No recipient can receive this report',
      });
    } catch (e) {
      await record('failed', { error: (e as Error).message.slice(0, 500) });
    }
  }
}

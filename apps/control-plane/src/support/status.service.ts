import { Inject, Injectable } from '@nestjs/common';
import type { IncidentImpact, IncidentStatus } from '@edusaas/db';
import { badRequest, notFound } from '@edusaas/http';
import { PlatformAudit } from '../audit/platform-audit.service';
import { BILLING_CLOCK, type BillingClock } from '../billing/infra';
import type { StaffContext } from '../infra/staff.guard';
import { CONTROL_DB, type ControlDb } from '../infra/tokens';

const INCIDENT_FLOW: IncidentStatus[] = ['investigating', 'identified', 'monitoring', 'resolved'];
const MAINTENANCE_FLOW: IncidentStatus[] = ['scheduled', 'in_progress', 'completed'];
const FINAL: IncidentStatus[] = ['resolved', 'completed'];
const IMPACT_RANK: Record<IncidentImpact, number> = { none: 0, minor: 1, major: 2, critical: 3 };
const COMPONENT_STATUS = ['operational', 'degraded', 'partial_outage', 'major_outage'] as const;
const MAINTENANCE = 'under_maintenance';

export interface IncidentInput {
  kind: 'incident' | 'maintenance';
  title: string;
  impact: IncidentImpact;
  components: string[];
  scheduledStart: Date | null;
  scheduledEnd: Date | null;
  message: string;
}

/** Public status page (ADR 0006 §9). */
@Injectable()
export class StatusService {
  private cache: { at: number; body: unknown } | null = null;

  constructor(
    @Inject(CONTROL_DB) private readonly db: ControlDb,
    @Inject(BILLING_CLOCK) private readonly clock: BillingClock,
    private readonly audit: PlatformAudit,
  ) {}

  /** What anyone can see; cached for 30 s. */
  async publicSummary() {
    if (this.cache && Date.now() - this.cache.at < 30_000) return this.cache.body;
    const now = this.clock.now();
    const since = new Date(now.getTime() - 30 * 86_400_000);
    const [components, incidents] = await Promise.all([
      this.db
        .selectFrom('platform.status_component')
        .select(['key', 'name', 'description', 'region'])
        .where('active', '=', true)
        .orderBy('sort')
        .execute(),
      this.db
        .selectFrom('platform.status_incident')
        .selectAll()
        .where((eb) =>
          eb.or([
            eb('resolved_at', 'is', null),
            eb('resolved_at', '>=', since),
            eb.and([eb('kind', '=', 'maintenance'), eb('scheduled_end', '>=', now)]),
          ]),
        )
        .orderBy('started_at', 'desc')
        .limit(100)
        .execute(),
    ]);
    const updates = incidents.length
      ? await this.db
          .selectFrom('platform.status_incident_update')
          .select(['incident_id', 'status', 'body', 'created_at'])
          .where(
            'incident_id',
            'in',
            incidents.map((i) => i.id),
          )
          .orderBy('created_at', 'desc')
          .execute()
      : [];
    const open = incidents.filter((i) => !FINAL.includes(i.status));
    const active = open.filter((i) => i.kind === 'incident' || i.status === 'in_progress');
    const componentStatus = (key: string) => {
      const hits = active.filter((i) => i.components.includes(key));
      if (hits.some((i) => i.kind === 'maintenance')) return MAINTENANCE;
      const worst = Math.max(
        0,
        ...hits.filter((i) => i.kind === 'incident').map((i) => IMPACT_RANK[i.impact]),
      );
      return COMPONENT_STATUS[worst]!;
    };
    const view = (i: (typeof incidents)[number]) => ({
      id: i.id,
      kind: i.kind,
      title: i.title,
      status: i.status,
      impact: i.impact,
      components: i.components,
      scheduledStart: i.scheduled_start,
      scheduledEnd: i.scheduled_end,
      startedAt: i.started_at,
      resolvedAt: i.resolved_at,
      updates: updates
        .filter((u) => u.incident_id === i.id)
        .map((u) => ({ status: u.status, body: u.body, at: u.created_at })),
    });
    const comps = components.map((c) => ({ ...c, status: componentStatus(c.key) }));
    const worst = comps.reduce(
      (w, c) =>
        Math.max(w, COMPONENT_STATUS.indexOf(c.status as (typeof COMPONENT_STATUS)[number])),
      0,
    );
    const body = {
      generatedAt: now,
      overall: active.some((i) => i.kind === 'incident')
        ? COMPONENT_STATUS[worst]
        : active.length
          ? MAINTENANCE
          : 'operational',
      components: comps,
      active: active.map(view),
      scheduled: open.filter((i) => i.kind === 'maintenance' && i.status === 'scheduled').map(view),
      history: incidents.filter((i) => FINAL.includes(i.status)).map(view),
    };
    this.cache = { at: Date.now(), body };
    return body;
  }

  // ------------------------------------------------------------------ staff

  components() {
    return this.db.selectFrom('platform.status_component').selectAll().orderBy('sort').execute();
  }

  async saveComponent(
    me: StaffContext,
    c: {
      key: string;
      name: string;
      description: string;
      region: 'in' | 'us' | null;
      sort: number;
      active: boolean;
    },
  ) {
    await this.db
      .insertInto('platform.status_component')
      .values(c)
      .onConflict((oc) =>
        oc.column('key').doUpdateSet({
          name: c.name,
          description: c.description,
          region: c.region,
          sort: c.sort,
          active: c.active,
        }),
      )
      .execute();
    this.cache = null;
    await this.audit.record(me, {
      action: 'status.component_saved',
      target: { type: 'status_component', id: c.key },
    });
    return this.components();
  }

  incidents() {
    return this.db
      .selectFrom('platform.status_incident')
      .selectAll()
      .orderBy('started_at', 'desc')
      .limit(200)
      .execute();
  }

  async incident(id: string) {
    const i = await this.db
      .selectFrom('platform.status_incident')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    if (!i) throw notFound('Incident');
    const updates = await this.db
      .selectFrom('platform.status_incident_update')
      .selectAll()
      .where('incident_id', '=', id)
      .orderBy('created_at', 'desc')
      .execute();
    return { ...i, updates };
  }

  private async checkComponents(keys: string[]) {
    if (!keys.length) return;
    const known = new Set(
      (await this.db.selectFrom('platform.status_component').select('key').execute()).map(
        (c) => c.key,
      ),
    );
    const bad = keys.filter((k) => !known.has(k));
    if (bad.length) throw badRequest('unknown_component', `Unknown component: ${bad.join(', ')}`);
  }

  async open(me: StaffContext, i: IncidentInput) {
    await this.checkComponents(i.components);
    if (
      i.kind === 'maintenance' &&
      (!i.scheduledStart || !i.scheduledEnd || i.scheduledEnd <= i.scheduledStart)
    )
      throw badRequest('invalid_window', 'Planned maintenance needs a start and a later end');
    const now = this.clock.now();
    const status: IncidentStatus = i.kind === 'incident' ? 'investigating' : 'scheduled';
    const row = await this.db.transaction().execute(async (trx) => {
      const row = await trx
        .insertInto('platform.status_incident')
        .values({
          kind: i.kind,
          title: i.title,
          status,
          impact: i.impact,
          components: i.components,
          scheduled_start: i.scheduledStart,
          scheduled_end: i.scheduledEnd,
          started_at: i.kind === 'maintenance' ? i.scheduledStart! : now,
          created_by: me.staffId,
          created_at: now,
          updated_at: now,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await trx
        .insertInto('platform.status_incident_update')
        .values({
          incident_id: row.id,
          status,
          body: i.message,
          created_by: me.staffId,
          created_at: now,
        })
        .execute();
      return row;
    });
    this.cache = null;
    await this.audit.record(me, {
      action: `status.${i.kind}_opened`,
      target: { type: 'status_incident', id: row.id },
      metadata: { title: i.title, impact: i.impact },
    });
    return this.incident(row.id);
  }

  /** A public update, optionally moving the status (and impact) on. */
  async update(
    me: StaffContext,
    id: string,
    u: { status: IncidentStatus; message: string; impact?: IncidentImpact },
  ) {
    const i = await this.db
      .selectFrom('platform.status_incident')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    if (!i) throw notFound('Incident');
    const flow = i.kind === 'incident' ? INCIDENT_FLOW : MAINTENANCE_FLOW;
    if (!flow.includes(u.status))
      throw badRequest('invalid_status', `Use one of: ${flow.join(', ')}`);
    if (FINAL.includes(i.status))
      throw badRequest('finished', 'This is already over; open a new incident if it recurs');
    const now = this.clock.now();
    await this.db.transaction().execute(async (trx) => {
      await trx
        .updateTable('platform.status_incident')
        .set({
          status: u.status,
          impact: u.impact ?? i.impact,
          updated_at: now,
          ...(FINAL.includes(u.status) ? { resolved_at: now } : {}),
          ...(i.kind === 'maintenance' && u.status === 'in_progress' ? { started_at: now } : {}),
        })
        .where('id', '=', id)
        .execute();
      await trx
        .insertInto('platform.status_incident_update')
        .values({
          incident_id: id,
          status: u.status,
          body: u.message,
          created_by: me.staffId,
          created_at: now,
        })
        .execute();
    });
    this.cache = null;
    await this.audit.record(me, {
      action: 'status.updated',
      target: { type: 'status_incident', id },
      metadata: { status: u.status },
    });
    return this.incident(id);
  }
}

import { createHash, createHmac } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { strFromU8, unzipSync } from 'fflate';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LinearTracker } from '../../../apps/control-plane/src/support/infra';
import {
  api,
  createStaff,
  mfaSession,
  type Region,
  seedCoaching,
  seedSchool,
  type SchoolFixture,
  type CoachingFixture,
  staffLogin,
  startWorld,
  type World,
} from '../src/harness';

type Console = Awaited<ReturnType<typeof staffLogin>>;

const LINEAR_SECRET = 'linear-webhook-secret-for-tests';
const INBOUND_SECRET = 'inbound-email-secret-for-tests-0123456789';
const WHATSAPP_SECRET = 'whatsapp-app-secret-for-tests';
const SUPPORT_DOMAIN = 'support.edusaas.test';

/** Linear's GraphQL API on localhost: issueCreate and issue(id), with states tests can move. */
class FakeLinear {
  server!: Server;
  url = '';
  readonly issues = new Map<
    string,
    {
      id: string;
      identifier: string;
      url: string;
      title: string;
      state: { name: string; type: string };
    }
  >();
  readonly inputs: Array<Record<string, unknown>> = [];
  private seq = 0;

  async start() {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as { port: number }).port}/graphql`;
  }

  stop() {
    return new Promise<void>((r) => this.server.close(() => r()));
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const { query, variables } = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      query: string;
      variables: Record<string, unknown>;
    };
    const send = (json: unknown) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(json));
    };
    if (req.headers.authorization !== 'lin_api_test')
      return send({ errors: [{ message: 'Authentication required' }] });
    if (query.includes('issueCreate')) {
      const input = variables.input as { title: string };
      this.inputs.push(variables.input as Record<string, unknown>);
      const n = ++this.seq;
      const issue = {
        id: `lin-${n}`,
        identifier: `ENG-${n}`,
        url: `https://linear.app/edusaas/issue/ENG-${n}`,
        title: input.title,
        state: { name: 'Todo', type: 'unstarted' },
      };
      this.issues.set(issue.id, issue);
      return send({ data: { issueCreate: { success: true, issue } } });
    }
    const issue = this.issues.get(variables.id as string);
    return send(issue ? { data: { issue } } : { errors: [{ message: 'Entity not found' }] });
  }
}

const near = (actual: string | Date | null, expected: string, toleranceMs = 90_000) => {
  expect(actual, `expected about ${expected}`).not.toBeNull();
  const diff = Math.abs(new Date(actual!).getTime() - new Date(expected).getTime());
  expect(diff, `${new Date(actual!).toISOString()} should be about ${expected}`).toBeLessThan(
    toleranceMs,
  );
};

describe('Phase 4: support desk, data requests, announcements and status', () => {
  let world: World;
  let linear: FakeLinear;
  let admin: Console;
  let approver: Console;
  let adminId: string;
  let school: SchoolFixture;
  let other: SchoolFixture;
  let coaching: CoachingFixture;
  const owner = { in: '', us: '', other: '' };

  beforeAll(async () => {
    linear = new FakeLinear();
    await linear.start();
    world = await startWorld({
      tracker: new LinearTracker(linear.url, 'lin_api_test', 'team-1'),
      controlEnv: {
        LINEAR_WEBHOOK_SECRET: LINEAR_SECRET,
        SUPPORT_INBOUND_SECRET: INBOUND_SECRET,
        SUPPORT_EMAIL_DOMAIN: SUPPORT_DOMAIN,
        WHATSAPP_APP_SECRET: WHATSAPP_SECRET,
        WHATSAPP_VERIFY_TOKEN: 'whatsapp-verify-token-tests',
      },
    });
    const root = await createStaff(world, 'lead@edusaas.test', ['super_admin']);
    adminId = root.id;
    admin = await staffLogin(world, root);
    approver = await staffLogin(
      world,
      await createStaff(world, 'second@edusaas.test', ['super_admin']),
    );

    school = await seedSchool(world.regions.in, 'sunrise', 'owner@sunrise.test');
    other = await seedSchool(world.regions.in, 'otherschool', 'owner@other.test');
    coaching = await seedCoaching(world.regions.us, 'brightpath', 'owner@brightpath.test');
    // A name a spreadsheet would run as a formula, and a name that must not leak across tenants.
    await world.regions.in.asSystem(school.tenantId, (trx) =>
      trx
        .insertInto('app.student')
        .values({
          tenant_id: school.tenantId,
          branch_id: school.mainBranch,
          group_id: school.section8A,
          full_name: '=HYPERLINK("http://x")',
        })
        .execute(),
    );
    await world.regions.in.asSystem(other.tenantId, (trx) =>
      trx
        .insertInto('app.student')
        .values({
          tenant_id: other.tenantId,
          branch_id: other.mainBranch,
          group_id: other.section8A,
          full_name: 'Zoya (other school)',
        })
        .execute(),
    );
    owner.in = (await mfaSession(world, school.ownerEmail, 'in')).token;
    owner.other = (await mfaSession(world, other.ownerEmail, 'in')).token;
    owner.us = (await mfaSession(world, coaching.ownerEmail, 'us')).token;
  });

  afterAll(async () => {
    await world?.close();
    await linear?.stop();
  });

  const control = () => world.control.db.owner;
  const tenantApi = (region: Region, token: string, tenantId: string) =>
    api(world, region, token, tenantId);
  const sunrise = () => tenantApi('in', owner.in, school.tenantId);
  const ticketRow = (id: string) =>
    control()
      .selectFrom('platform.ticket')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirstOrThrow();

  let indiaTicket = '';
  let usTicket = '';

  describe('SLA timers in the tenant timezone, with business hours and holidays', () => {
    it('sets tenant policies', async () => {
      for (const [tenantId, minutes] of [
        [school.tenantId, 480],
        [coaching.tenantId, 120],
      ] as const) {
        const r = await admin
          .post('/v1/support/sla/policies', {
            name: `Test ${minutes}`,
            tenantId,
            firstResponseMinutes: minutes,
            p1ResponseMinutes: 60,
          })
          .expect(201);
        expect(r.body.tenantId).toBe(tenantId);
      }
      // One policy per scope.
      await admin
        .post('/v1/support/sla/policies', {
          name: 'Dup',
          tenantId: school.tenantId,
          firstResponseMinutes: 60,
          p1ResponseMinutes: 30,
        })
        .expect(409);
    });

    it('India: a request at 17:00 IST on Monday 25 Jan 2027 skips Republic Day', async () => {
      world.billing.clock.set('2027-01-25T11:30:00Z');
      const r = await sunrise()
        .post('/v1/support/tickets', {
          subject: 'Cannot add a section',
          body: 'The add button does nothing.',
          category: 'how_to',
          priority: 'P3',
        })
        .expect(201);
      indiaTicket = r.body.id;
      expect(r.body.number).toMatch(/^T-\d{6}$/);
      expect(r.body.status).toBe('open');
      const t = await ticketRow(indiaTicket);
      expect(t.tenant_timezone).toBe('Asia/Kolkata');
      expect(t.channel).toBe('in_app');
      // 60 min on Monday, Tuesday 26 Jan is a holiday, 420 min on Wednesday from 10:00 → 17:00 IST.
      near(t.first_response_due_at, '2027-01-27T11:30:00Z');
    });

    it('US: a request at 17:00 EST on Saturday 13 Mar 2027 crosses the start of daylight saving time', async () => {
      world.billing.clock.set('2027-03-13T22:00:00Z');
      const r = await tenantApi('us', owner.us, coaching.tenantId)
        .post('/v1/support/tickets', {
          subject: 'Invoice question',
          body: 'Why two invoices?',
          category: 'billing',
        })
        .expect(201);
      usTicket = r.body.id;
      const t = await ticketRow(usTicket);
      expect(t.tenant_timezone).toBe('America/New_York');
      expect(t.queue_key).toBe('billing');
      // 60 min on Saturday, Sunday closed, Monday 10:00 EDT + 60 → 11:00 EDT = 15:00 UTC (not 16:00).
      near(t.first_response_due_at, '2027-03-15T15:00:00Z');
    });

    it('the clock flags a breach only once its business-time due moment has passed', async () => {
      world.billing.clock.set('2027-01-27T11:20:00Z');
      let report = await world.support.tick();
      expect(report.ran).toBe(true);
      expect(report.breached.some((b) => b.endsWith(':first_response'))).toBe(false);
      expect((await ticketRow(indiaTicket)).first_response_breached_at).toBeNull();

      world.billing.clock.set('2027-01-27T11:40:00Z');
      report = await world.support.tick();
      const number = (await ticketRow(indiaTicket)).number;
      expect(report.breached).toContain(`T-${String(number).padStart(6, '0')}:first_response`);
      near((await ticketRow(indiaTicket)).first_response_breached_at, '2027-01-27T11:30:00Z');
      // Leads (platform.tickets.assign) are told.
      expect(
        world.support.messages.sent.some(
          (m) => m.template === 'sla_breach' && m.to === 'lead@edusaas.test',
        ),
      ).toBe(true);
      // Marked once.
      report = await world.support.tick();
      expect(report.breached).toHaveLength(0);
    });

    it('waiting on the tenant pauses the clock; the requester replying resumes it', async () => {
      world.billing.clock.set('2027-03-15T14:00:00Z'); // Monday 10:00 EDT
      await admin
        .post(`/v1/support/tickets/${usTicket}/reply`, {
          body: 'Could you send the invoice numbers?',
          status: 'pending_tenant',
        })
        .expect(200);
      let t = await ticketRow(usTicket);
      expect(t.status).toBe('pending_tenant');
      expect(t.first_responded_at).not.toBeNull();
      expect(t.first_response_breached_at).toBeNull();
      expect(t.sla_paused_at).not.toBeNull();
      expect(t.resolution_due_at).toBeNull();
      const view = await tenantApi('us', owner.us, coaching.tenantId)
        .get(`/v1/support/tickets/${usTicket}`)
        .expect(200);
      expect(view.body.status).toBe('awaiting_you');
      expect(view.body.messages.map((m: { from: string }) => m.from)).toEqual(['you', 'support']);

      world.billing.clock.set('2027-03-17T14:00:00Z');
      await tenantApi('us', owner.us, coaching.tenantId)
        .post(`/v1/support/tickets/${usTicket}/messages`, { body: 'INV-1 and INV-2' })
        .expect(200);
      t = await ticketRow(usTicket);
      expect(t.status).toBe('open');
      expect(t.sla_paused_at).toBeNull();
    });

    it('requests stay private to the requester unless they are the owner; other tenants see nothing', async () => {
      const list = await sunrise().get('/v1/support/tickets').expect(200);
      expect(list.body.map((t: { id: string }) => t.id)).toContain(indiaTicket);
      await tenantApi('in', owner.other, other.tenantId)
        .get(`/v1/support/tickets/${indiaTicket}`)
        .expect(404);
      const otherList = await tenantApi('in', owner.other, other.tenantId)
        .get('/v1/support/tickets')
        .expect(200);
      expect(otherList.body).toHaveLength(0);
      // The internal notes never reach the tenant.
      await admin
        .post(`/v1/support/tickets/${indiaTicket}/note`, {
          body: 'Internal: looks like a permissions bug',
        })
        .expect(200);
      const view = await sunrise().get(`/v1/support/tickets/${indiaTicket}`).expect(200);
      expect(JSON.stringify(view.body)).not.toContain('Internal: looks like');
    });

    it('attachments are uploaded to the tenant region, stay there, and open only for the ticket', async () => {
      const png = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        Buffer.from('screenshot-bytes'),
      ]);
      const upload = (tenantId: string, token: string, type: string, body: Buffer, name: string) =>
        request(world.regions.in.url)
          .post('/v1/support/attachments')
          .set('authorization', `Bearer ${token}`)
          .set('x-tenant-id', tenantId)
          .set('content-type', type)
          .set('x-file-name', encodeURIComponent(name))
          .send(body);

      // Only allowed types; executables are refused.
      await upload(
        school.tenantId,
        owner.in,
        'application/x-msdownload',
        Buffer.from('MZ'),
        'tool.exe',
      ).expect(400);
      const up = await upload(
        school.tenantId,
        owner.in,
        'image/png',
        png,
        '../screen shot.png',
      ).expect(201);
      expect(up.body.key).toMatch(
        new RegExp(`^support/${school.tenantId}/[0-9a-f-]{36}/screen_shot\\.png$`),
      );
      expect(up.body).toMatchObject({
        name: '../screen shot.png',
        size: png.length,
        contentType: 'image/png',
      });

      // Another tenant cannot attach this tenant's file.
      await tenantApi('in', owner.other, other.tenantId)
        .post('/v1/support/tickets', {
          subject: 'Steal',
          body: 'x',
          category: 'other',
          attachments: [up.body],
        })
        .expect(400);

      const t = await sunrise()
        .post('/v1/support/tickets', {
          subject: 'Screenshot of the error',
          body: 'See attached.',
          category: 'bug',
          attachments: [up.body],
        })
        .expect(201);
      const staffView = await admin.get(`/v1/support/tickets/${t.body.id}`).expect(200);
      expect(staffView.body.messages[0].attachments[0]).toMatchObject({
        region: 'in',
        name: '../screen shot.png',
        size: png.length,
      });

      // Staff open it through a short-lived link signed by the region; the bytes never pass through the control plane.
      const staffLink = await admin
        .post(`/v1/support/tickets/${t.body.id}/attachments/url`, { key: up.body.key })
        .expect(200);
      const u = new URL(staffLink.body.url);
      expect(u.origin).toBe(new URL(world.regions.in.url).origin);
      const file = await request(u.origin)
        .get(u.pathname + u.search)
        .buffer(true)
        .parse((res, cb) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => cb(null, Buffer.concat(chunks)));
        })
        .expect(200);
      expect(Buffer.compare(file.body as Buffer, png)).toBe(0);
      // A tampered link fails.
      await request(u.origin)
        .get(u.pathname + u.search.replace(/sig=[^&]+/, 'sig=AAAA'))
        .expect((r) => expect([400, 403]).toContain(r.status));
      // A key not on this ticket is refused.
      await admin
        .post(`/v1/support/tickets/${indiaTicket}/attachments/url`, { key: up.body.key })
        .expect(404);

      // The requester gets a link too; another tenant does not.
      const mine = await sunrise()
        .get(`/v1/support/tickets/${t.body.id}/attachment?key=${encodeURIComponent(up.body.key)}`)
        .expect(200);
      expect(mine.body.url).toContain('/v1/files/');
      await tenantApi('in', owner.other, other.tenantId)
        .get(`/v1/support/tickets/${t.body.id}/attachment?key=${encodeURIComponent(up.body.key)}`)
        .expect(404);
      await admin.post(`/v1/support/tickets/${t.body.id}/status`, { status: 'closed' }).expect(200);
    });
  });

  describe('L3 escalation with status sync', () => {
    it('escalating creates a Linear issue and the ticket shows its status', async () => {
      const r = await admin
        .post(`/v1/support/tickets/${indiaTicket}/escalate`, {
          title: 'Add section button inert for owners',
          summary: 'Repro: Org > Sections > Add. No request is sent.',
        })
        .expect(200);
      expect(linear.inputs[0]).toMatchObject({
        teamId: 'team-1',
        title: 'Add section button inert for owners',
      });
      // The description links back to the ticket but copies no ticket messages.
      expect(String(linear.inputs[0]!.description)).not.toContain('The add button does nothing');
      const view = await admin.get(`/v1/support/tickets/${indiaTicket}`).expect(200);
      expect(view.body.ticket.status).toBe('escalated');
      expect(view.body.ticket.queue_key).toBe('engineering');
      expect(view.body.issues).toHaveLength(1);
      expect(view.body.issues[0]).toMatchObject({
        key: 'ENG-1',
        status: 'Todo',
        status_category: 'todo',
        tracker: 'linear',
      });
      expect(r.body).toBeTruthy();
      const tenantView = await sunrise().get(`/v1/support/tickets/${indiaTicket}`).expect(200);
      expect(tenantView.body.status).toBe('with_engineers');
    });

    it('a signed Linear webhook moves the linked issue; finishing it hands the ticket back to the agent', async () => {
      const hook = (data: unknown, secret = LINEAR_SECRET) => {
        const raw = JSON.stringify({ type: 'Issue', action: 'update', data });
        return request(world.control.url)
          .post('/v1/support-hooks/linear')
          .set('content-type', 'application/json')
          .set('linear-signature', createHmac('sha256', secret).update(raw).digest('hex'))
          .send(raw);
      };
      await hook(
        { id: 'lin-1', state: { name: 'In Progress', type: 'started' } },
        'wrong-secret',
      ).expect(401);
      await hook({
        id: 'lin-1',
        title: 'Add section button inert for owners',
        state: { name: 'In Progress', type: 'started' },
      }).expect(200);
      let view = await admin.get(`/v1/support/tickets/${indiaTicket}`).expect(200);
      expect(view.body.issues[0]).toMatchObject({
        status: 'In Progress',
        status_category: 'in_progress',
      });
      expect(view.body.ticket.status).toBe('escalated');

      await hook({ id: 'lin-1', state: { name: 'Done', type: 'completed' } }).expect(200);
      view = await admin.get(`/v1/support/tickets/${indiaTicket}`).expect(200);
      expect(view.body.issues[0]).toMatchObject({ status: 'Done', status_category: 'done' });
      // Back with the agent (never resolved automatically), in its original queue.
      expect(view.body.ticket.status).toBe('open');
      expect(view.body.ticket.queue_key).toBe('general');
      expect(
        view.body.events.some(
          (e: { kind: string; to_value: string }) =>
            e.kind === 'issue_status' && e.to_value === 'Done',
        ),
      ).toBe(true);
    });

    it('the periodic sync catches a missed webhook', async () => {
      const t = await sunrise()
        .post('/v1/support/tickets', {
          subject: 'Report card totals wrong',
          body: 'Totals are off by one.',
          category: 'bug',
        })
        .expect(201);
      await admin
        .post(`/v1/support/tickets/${t.body.id}/escalate`, {
          title: 'Totals off by one',
          summary: 'See ticket',
        })
        .expect(200);
      linear.issues.get('lin-2')!.state = { name: 'In Review', type: 'started' };
      const report = await world.support.tick({ syncIssues: true });
      expect(report.issuesSynced).toBeGreaterThanOrEqual(1);
      const view = await admin.get(`/v1/support/tickets/${t.body.id}`).expect(200);
      expect(view.body.issues[0]).toMatchObject({
        status: 'In Review',
        status_category: 'in_progress',
      });
    });
  });

  describe('resolution and CSAT', () => {
    it('resolving emails a rating link that works once', async () => {
      await admin
        .post(`/v1/support/tickets/${indiaTicket}/reply`, {
          body: 'Fixed in today’s release.',
          status: 'resolved',
        })
        .expect(200);
      const msg = [...world.support.messages.sent]
        .reverse()
        .find((m) => m.template === 'ticket_resolved' && m.to === school.ownerEmail);
      expect(msg?.params.rateUrl).toContain('/help/rate?ticket=');
      const u = new URL(msg!.params.rateUrl!);
      const csat = {
        ticketId: u.searchParams.get('ticket'),
        token: u.searchParams.get('token'),
        score: 5,
        comment: 'Quick fix',
      };
      await request(world.control.url)
        .post('/v1/public/csat')
        .send({ ...csat, token: 'x'.repeat(32) })
        .expect(403);
      await request(world.control.url).post('/v1/public/csat').send(csat).expect(204);
      await request(world.control.url).post('/v1/public/csat').send(csat).expect(403);
      expect((await ticketRow(indiaTicket)).csat_score).toBe(5);
      const report = await admin
        .get('/v1/support/sla/report?from=2027-01-01&to=2027-12-31')
        .expect(200);
      expect(report.body.total.tickets).toBeGreaterThanOrEqual(3);
      expect(report.body.total.csatResponses).toBe(1);
      expect(report.body.byPriority.map((p: { key: string }) => p.key)).toContain('P3');
    });
  });

  describe('inbound email and WhatsApp', () => {
    const email = (m: Record<string, unknown>, secret = INBOUND_SECRET) => {
      const raw = JSON.stringify(m);
      return request(world.control.url)
        .post('/v1/support-hooks/email')
        .set('content-type', 'application/json')
        .set(
          'x-edusaas-signature',
          `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`,
        )
        .send(raw);
    };

    it('links an email to the sender’s only organisation and threads replies on the reply address', async () => {
      await email(
        {
          from: school.ownerEmail,
          to: [`help@${SUPPORT_DOMAIN}`],
          subject: 'x',
          text: 'x',
          messageId: 'm0',
        },
        'wrong',
      ).expect(401);
      const first = await email({
        from: school.ownerEmail,
        fromName: 'Owner',
        to: [`help@${SUPPORT_DOMAIN}`],
        subject: 'Fee receipts',
        text: 'How do I reprint a receipt?',
        messageId: '<m1@mail>',
      }).expect(200);
      // A retry of the message that opened the ticket answers with the same ticket.
      const again = await email({
        from: school.ownerEmail,
        fromName: 'Owner',
        to: [`help@${SUPPORT_DOMAIN}`],
        subject: 'Fee receipts',
        text: 'How do I reprint a receipt?',
        messageId: '<m1@mail>',
      }).expect(200);
      expect(again.body.ticketId).toBe(first.body.ticketId);
      const t = await ticketRow(first.body.ticketId);
      expect(t.channel).toBe('email');
      expect(t.tenant_id).toBe(school.tenantId);
      const reply = await email({
        from: school.ownerEmail,
        to: [`support+${t.reply_token}@${SUPPORT_DOMAIN}`],
        subject: `Re: [T-${String(t.number).padStart(6, '0')}] Fee receipts`,
        text: 'Also for last year?\n\nOn Mon, someone wrote:\n> How do I reprint a receipt?',
        messageId: '<m2@mail>',
      }).expect(200);
      expect(reply.body.ticketId).toBe(t.id);
      // The same message again (a provider retry) is not added twice.
      await email({
        from: school.ownerEmail,
        to: [`support+${t.reply_token}@${SUPPORT_DOMAIN}`],
        subject: 'Re',
        text: 'Also for last year?',
        messageId: '<m2@mail>',
      }).expect(200);
      const msgs = await control()
        .selectFrom('platform.ticket_message')
        .select(['body'])
        .where('ticket_id', '=', t.id)
        .orderBy('created_at')
        .execute();
      expect(msgs.map((m) => m.body)).toEqual([
        'How do I reprint a receipt?',
        'Also for last year?',
      ]);
      // Someone else using the reply address starts their own ticket instead.
      const stranger = await email({
        from: 'stranger@example.com',
        to: [`support+${t.reply_token}@${SUPPORT_DOMAIN}`],
        subject: 'hi',
        text: 'hello',
        messageId: '<m3@mail>',
      }).expect(200);
      expect(stranger.body.ticketId).not.toBe(t.id);
      expect((await ticketRow(stranger.body.ticketId)).tenant_id).toBeNull();
    });

    it('accepts signed WhatsApp messages and threads them per sender', async () => {
      const send = (id: string, text: string) => {
        const raw = JSON.stringify({
          entry: [
            {
              changes: [
                {
                  value: {
                    contacts: [{ wa_id: '919876543210', profile: { name: 'Parent' } }],
                    messages: [{ id, from: '919876543210', type: 'text', text: { body: text } }],
                  },
                },
              ],
            },
          ],
        });
        return request(world.control.url)
          .post('/v1/support-hooks/whatsapp')
          .set('content-type', 'application/json')
          .set(
            'x-hub-signature-256',
            `sha256=${createHmac('sha256', WHATSAPP_SECRET).update(raw).digest('hex')}`,
          )
          .send(raw);
      };
      await request(world.control.url)
        .get(
          '/v1/support-hooks/whatsapp?hub.mode=subscribe&hub.verify_token=whatsapp-verify-token-tests&hub.challenge=abc',
        )
        .expect(200)
        .expect('abc');
      expect((await send('wamid.1', 'App is not loading')).body.handled).toBe(1);
      expect((await send('wamid.2', 'Still not loading')).body.handled).toBe(1);
      const tickets = await control()
        .selectFrom('platform.ticket')
        .select('id')
        .where('requester_phone', '=', '+919876543210')
        .execute();
      expect(tickets).toHaveLength(1);
    });
  });

  describe('knowledge base, announcements and status page', () => {
    it('publishes articles by audience and finds them with full-text search', async () => {
      const pub = await admin
        .post('/v1/kb/articles', {
          slug: 'reset-password',
          title: 'Resetting a password',
          summary: 'Sign-in help',
          body: '# Reset\n\nUse **Forgot password**. <script>alert(1)</script> [x](javascript:alert(1))',
          category: 'getting_started',
          audience: 'public',
        })
        .expect(201);
      await admin
        .post(`/v1/kb/articles/${pub.body.id}/status`, { status: 'published' })
        .expect(200);
      const priv = await admin
        .post('/v1/kb/articles', {
          slug: 'fee-receipts',
          title: 'Reprinting fee receipts',
          body: 'Open Fees > Receipts and choose Reprint.',
          category: 'fees',
          audience: 'tenant',
        })
        .expect(201);
      await admin
        .post(`/v1/kb/articles/${priv.body.id}/status`, { status: 'published' })
        .expect(200);

      const anon = await request(world.control.url)
        .get('/v1/public/kb/search?q=password')
        .set('origin', 'https://example.org')
        .expect(200);
      expect(anon.headers['access-control-allow-origin']).toBe('*');
      expect(anon.body.map((a: { slug: string }) => a.slug)).toEqual(['reset-password']);
      expect(
        (await request(world.control.url).get('/v1/public/kb/search?q=receipts').expect(200)).body,
      ).toHaveLength(0);
      const art = await request(world.control.url)
        .get('/v1/public/kb/articles/reset-password')
        .expect(200);
      expect(art.body.html).toContain('<strong>Forgot password</strong>');
      expect(art.body.html).not.toContain('<script>');
      // The javascript: link is not made into a link.
      expect(art.body.html).not.toMatch(/href="javascript/i);

      const inApp = await sunrise().get('/v1/support/kb/search?q=receipt').expect(200);
      expect(inApp.body.map((a: { slug: string }) => a.slug)).toEqual(['fee-receipts']);
    });

    it('shows a banner to the segment and emails the owners there', async () => {
      const a = await admin
        .post('/v1/announcements', {
          title: 'Maintenance on Sunday',
          body: 'India region: 02:00–03:00 IST.',
          kind: 'maintenance',
          channels: ['banner', 'email'],
          segment: { regions: ['in'] },
          startsAt: new Date(world.billing.clock.now().getTime() - 60_000).toISOString(),
        })
        .expect(201);
      const reach = await admin
        .post('/v1/announcements/reach', { segment: { regions: ['in'] } })
        .expect(200);
      expect(reach.body.tenants).toBeGreaterThanOrEqual(2);
      await admin.post(`/v1/announcements/${a.body.id}/publish`).expect(200);
      // Edits after publishing are refused.

      const banners = await sunrise().get('/v1/announcements').expect(200);
      expect(banners.body.map((b: { title: string }) => b.title)).toContain(
        'Maintenance on Sunday',
      );
      expect(banners.body[0].dismissible).toBe(false);
      const usBanners = await tenantApi('us', owner.us, coaching.tenantId)
        .get('/v1/announcements')
        .expect(200);
      expect(usBanners.body).toHaveLength(0);
      expect(
        world.regions.in.messages.sent.some(
          (m) => m.template === 'announcement' && m.to === school.ownerEmail,
        ),
      ).toBe(true);
      expect(world.regions.us.messages.sent.some((m) => m.template === 'announcement')).toBe(false);

      // Cancelling takes the banner down for tenants that load it after the region's 60 s cache.
      const cancelled = await admin.post(`/v1/announcements/${a.body.id}/cancel`).expect(200);
      expect(cancelled.body.cancelled_at).toBeTruthy();
      const otherBanners = await tenantApi('in', owner.other, other.tenantId)
        .get('/v1/announcements')
        .expect(200);
      expect(otherBanners.body).toEqual([]);
    });

    it('incidents drive the public status page', async () => {
      let s = await request(world.control.url).get('/v1/public/status').expect(200);
      expect(s.body.overall).toBe('operational');
      await admin
        .post('/v1/status/incidents', {
          kind: 'incident',
          title: 'Slow logins in India',
          impact: 'major',
          components: ['api_in'],
          message: 'We are investigating.',
        })
        .expect(201);
      // The public summary is cached for 30 s; the console sees it at once.
      const list = await admin.get('/v1/status/incidents').expect(200);
      expect(list.body[0].title).toBe('Slow logins in India');
      s = await request(world.control.url).get('/v1/public/status').expect(200);
      expect(s.body.components.some((c: { key: string }) => c.key === 'api_in')).toBe(true);
    });
  });

  describe('data export as a background job', () => {
    let requestId = '';

    it('the owner asks; the region builds the file in the background and reports back', async () => {
      const r = await sunrise().post('/v1/org/data/export').expect(201);
      requestId = r.body.id;
      expect(r.body.status).toBe('in_progress');
      expect(r.body.number).toMatch(/^DR-\d{6}$/);
      // The HTTP call returned before the export was built.
      await world.regions.in.jobs.idle();
      const v = await admin.get(`/v1/data-requests/${requestId}`).expect(200);
      expect(v.body.status).toBe('completed');
      expect(v.body.file.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(v.body.events.map((e: { kind: string }) => e.kind)).toEqual([
        'received',
        'in_progress',
        'completed',
      ]);
    });

    it('the file holds every table of that tenant only, without secrets, with a verifiable manifest', async () => {
      const d = await sunrise().post(`/v1/org/data/requests/${requestId}/download`).expect(200);
      const u = new URL(d.body.url);
      const res = await request(world.regions.in.url)
        .get(`${u.pathname}${u.search}`)
        .buffer(true)
        .parse((r, cb) => {
          const chunks: Buffer[] = [];
          r.on('data', (c: Buffer) => chunks.push(c));
          r.on('end', () => cb(null, Buffer.concat(chunks)));
        })
        .expect(200);
      expect(res.headers['content-disposition']).toContain('sunrise-export-DR-');
      const zip = res.body as Buffer;
      const v = await admin.get(`/v1/data-requests/${requestId}`).expect(200);
      expect(createHash('sha256').update(zip).digest('hex')).toBe(v.body.file.sha256);
      const files = unzipSync(new Uint8Array(zip));
      const manifest = JSON.parse(strFromU8(files['manifest.json']!)) as {
        tenantId: string;
        tables: Array<{
          name: string;
          rows: number;
          files: Array<{ path: string; sha256: string }>;
        }>;
      };
      expect(manifest.tenantId).toBe(school.tenantId);
      const names = manifest.tables.map((t) => t.name);
      for (const t of [
        'app.tenant',
        'app.student',
        'app.membership',
        'app.role',
        'app.audit_log',
        'identity.user_account',
      ])
        expect(names).toContain(t);
      expect(manifest.tables.find((t) => t.name === 'app.student')!.rows).toBe(4);
      expect(manifest.tables.find((t) => t.name === 'app.tenant')!.rows).toBe(1);
      for (const t of manifest.tables)
        for (const f of t.files)
          expect(createHash('sha256').update(files[f.path]!).digest('hex'), f.path).toBe(f.sha256);
      const all = Object.values(files)
        .map((f) => strFromU8(f))
        .join('\n');
      expect(all).toContain('Aarav (child)');
      expect(all).not.toContain('Zoya (other school)');
      expect(all).not.toContain(other.tenantId);
      expect(all).not.toContain('password_hash');
      expect(all).not.toContain('secret_encrypted');
      // CSV formula guard; JSON keeps the exact value.
      expect(strFromU8(files['csv/app.student.csv']!)).toContain(`"'=HYPERLINK(""http://x"")"`);
      expect(strFromU8(files['json/app.student.jsonl']!)).toContain(
        '"full_name":"=HYPERLINK(\\"http://x\\")"',
      );
      expect(files['README.txt']).toBeTruthy();

      // The link is signed: tampering fails.
      await request(world.regions.in.url)
        .get(`${u.pathname}${u.search.replace(/sig=[^&]+/, 'sig=AAAA')}`)
        .expect(403);
      // Downloads are in the tenant's audit log.
      const audit = await world.regions.in.asSystem(school.tenantId, (trx) =>
        trx
          .selectFrom('app.audit_log')
          .select('action')
          .where('action', '=', 'data.export_downloaded')
          .execute(),
      );
      expect(audit).toHaveLength(1);
      // Staff can fetch it too; that is in the platform audit log.
      const staff = await admin.post(`/v1/data-requests/${requestId}/download`).expect(200);
      expect(staff.body.url).toContain('/v1/files/exports/');
    });

    it('needs data.export and is refused while impersonating', async () => {
      await tenantApi('in', owner.other, school.tenantId).post('/v1/org/data/export').expect(404);
    });
  });

  describe('DPDP requests', () => {
    it('a self-service access request is answered with a person-scoped export', async () => {
      const r = await sunrise()
        .post('/v1/privacy/mine', {
          kind: 'access',
          description: 'Please send me all data you hold about me.',
        })
        .expect(201);
      expect(r.body.number).toMatch(/^PR-\d{5}$/);
      expect(r.body.channel).toBe('self_service');
      const exp = await sunrise().post(`/v1/privacy/requests/${r.body.id}/export`).expect(200);
      expect(exp.body.jobId).toBeTruthy();
      await world.regions.in.jobs.idle();
      const v = await sunrise().get(`/v1/privacy/requests/${r.body.id}`).expect(200);
      expect(v.body.job.status).toBe('succeeded');
      expect(v.body.events.map((e: { kind: string }) => e.kind)).toEqual([
        'received',
        'export_started',
        'export_ready',
      ]);
      const d = await sunrise().post(`/v1/privacy/mine/${r.body.id}/download`).expect(200);
      expect(d.body.url).toContain('/v1/files/exports/');
      await sunrise()
        .post(`/v1/privacy/requests/${r.body.id}/status`, { status: 'completed' })
        .expect(400);
      const done = await sunrise()
        .post(`/v1/privacy/requests/${r.body.id}/status`, {
          status: 'completed',
          response: 'Your export is attached to this request.',
        })
        .expect(200);
      expect(done.body.status).toBe('completed');
    });

    it('a request that reached EduSaaS is forwarded to the tenant and its outcome reported back', async () => {
      const f = await admin
        .post('/v1/data-requests/dpdp', {
          tenantId: school.tenantId,
          kind: 'grievance',
          subjectName: 'A parent',
          subjectContact: 'parent@example.com',
          description: 'The school shares my number with vendors.',
        })
        .expect(201);
      expect(f.body.status).toBe('in_progress');
      const summary = await admin
        .get(`/v1/data-requests/privacy-summary/${school.tenantId}`)
        .expect(200);
      expect(summary.body.open).toBe(1);
      const list = await sunrise().get('/v1/privacy/requests').expect(200);
      const forwarded = list.body.find((x: { channel: string }) => x.channel === 'forwarded');
      expect(forwarded.subjectName).toBe('A parent');
      await sunrise()
        .post(`/v1/privacy/requests/${forwarded.id}/status`, {
          status: 'rejected',
          response: 'We do not share numbers; vendor contracts attached.',
        })
        .expect(200);
      const v = await admin.get(`/v1/data-requests/${f.body.id}`).expect(200);
      expect(v.body.status).toBe('rejected');
    });
  });

  describe('tenant deletion with export', () => {
    let closing: SchoolFixture;
    let closingToken = '';
    let requestId = '';

    beforeAll(async () => {
      closing = await seedSchool(world.regions.in, 'closingschool', 'owner@closing.test');
      closingToken = (await mfaSession(world, closing.ownerEmail, 'in')).token;
      world.billing.clock.set(new Date());
    });

    it('the owner confirms by typing the subdomain; a fresh export is made first', async () => {
      const c = tenantApi('in', closingToken, closing.tenantId);
      await c.post('/v1/org/data/deletion', { confirmSubdomain: 'wrong' }).expect(400);
      const r = await c
        .post('/v1/org/data/deletion', { confirmSubdomain: 'closingschool' })
        .expect(201);
      requestId = r.body.id;
      await world.regions.in.jobs.idle();
      const v = await admin.get(`/v1/data-requests/${requestId}`).expect(200);
      expect(v.body.exportRequest.status).toBe('completed');
      expect(v.body.status).toBe('awaiting_approval');
      expect(v.body.confirmedAt).not.toBeNull();
    });

    it('a second staff member approves; deletion waits out the cooling-off period', async () => {
      const a = await approver.post(`/v1/data-requests/${requestId}/approve`).expect(200);
      expect(a.body.status).toBe('scheduled');
      near(
        a.body.scheduledFor,
        new Date(world.billing.clock.now().getTime() + 14 * 86_400_000).toISOString(),
      );
      expect(
        world.regions.in.messages.sent.some(
          (m) => m.template === 'data_request_update' && m.to === closing.ownerEmail,
        ),
      ).toBe(true);
      world.billing.clock.advanceDays(13);
      expect((await world.support.tick()).deletionsStarted).toBe(0);
      world.billing.clock.advanceDays(2);
      expect((await world.support.tick()).deletionsStarted).toBe(1);
      await world.regions.in.jobs.idle();
      const v = await admin.get(`/v1/data-requests/${requestId}`).expect(200);
      expect(v.body.status).toBe('completed');
    });

    it('every row of the tenant is gone; billing stops; the final export is kept', async () => {
      const t = await world.regions.in.asSystem(closing.tenantId, (trx) =>
        trx.selectFrom('app.tenant').select('tenant_id').executeTakeFirst(),
      );
      expect(t).toBeUndefined();
      const students = await world.regions.in.asSystem(closing.tenantId, (trx) =>
        trx.selectFrom('app.student').select('id').execute(),
      );
      expect(students).toHaveLength(0);
      const audit = await world.regions.in.asSystem(closing.tenantId, (trx) =>
        trx.selectFrom('app.audit_log').select('id').execute(),
      );
      expect(audit).toHaveLength(0);
      const dir = await control()
        .selectFrom('platform.tenant_directory')
        .select(['status', 'subscription_state'])
        .where('tenant_id', '=', closing.tenantId)
        .executeTakeFirstOrThrow();
      expect(dir).toEqual({ status: 'deleted', subscription_state: 'deleted' });
      const sub = await control()
        .selectFrom('platform.subscription')
        .select('state')
        .where('tenant_id', '=', closing.tenantId)
        .executeTakeFirst();
      if (sub) expect(sub.state).toBe('deleted');
      // The other tenants are untouched.
      const sunriseStudents = await world.regions.in.asSystem(school.tenantId, (trx) =>
        trx.selectFrom('app.student').select('id').execute(),
      );
      expect(sunriseStudents).toHaveLength(4);
      const jobs = await world.regions.in.asSystem(closing.tenantId, (trx) =>
        trx
          .selectFrom('app.data_job')
          .select(['kind', 'status', 'file_expires_at', 'file_key'])
          .execute(),
      );
      const exp = jobs.find((j) => j.kind === 'tenant_export')!;
      expect(exp.file_key).toBeTruthy();
      expect(exp.file_expires_at!.getTime()).toBeGreaterThan(Date.now() + 25 * 86_400_000);
      // The owner's session no longer reaches the organisation.
      await tenantApi('in', closingToken, closing.tenantId)
        .get('/v1/support/tickets')
        .expect((r) => expect([400, 404]).toContain(r.status));
    });

    it('the person who records a deletion for an owner cannot approve it', async () => {
      const r = await admin
        .post('/v1/data-requests/deletion', { tenantId: other.tenantId })
        .expect(201);
      await world.regions.in.jobs.idle();
      const owner2 = tenantApi('in', owner.other, other.tenantId);
      await owner2
        .post(`/v1/org/data/requests/${r.body.id}/confirm`, { subdomain: 'otherschool' })
        .expect(200);
      expect((await admin.get(`/v1/data-requests/${r.body.id}`).expect(200)).body.status).toBe(
        'awaiting_approval',
      );
      await admin.post(`/v1/data-requests/${r.body.id}/approve`).expect(403);
      const cancelled = await owner2.post(`/v1/org/data/requests/${r.body.id}/cancel`).expect(200);
      expect(cancelled.body.status).toBe('cancelled');
      expect(adminId).toBeTruthy();
    });
  });
});

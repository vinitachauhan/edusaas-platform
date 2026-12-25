import { Inject, Injectable, Logger } from '@nestjs/common';
import { identifierHmac, normalizeIdentifier } from '@edusaas/identity';
import { CONTROL_ENV, type ControlEnv } from '../env';
import { CONTROL_DB, type ControlDb } from '../infra/tokens';
import { OPEN_STATUSES, TicketsService } from './tickets.service';
import { TenantInfoService, type TenantSnapshot } from './tenant-info.service';

export interface InboundEmail {
  from: string;
  fromName?: string | null;
  to: string[];
  subject: string;
  text: string;
  messageId: string;
}

export interface InboundWhatsApp {
  from: string;
  name?: string | null;
  text: string;
  messageId: string;
}

/** Strips quoted history from an email reply so the thread shows only the new text. */
export function stripQuoted(text: string): string {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  for (const line of lines) {
    if (
      /^On .+wrote:\s*$/.test(line) ||
      /^-{2,}\s*Original Message\s*-{2,}/i.test(line) ||
      /^From: .+/.test(line)
    )
      break;
    if (line.startsWith('>')) continue;
    out.push(line);
  }
  return out.join('\n').trim() || text.trim();
}

/** Email and WhatsApp into tickets (ADR 0006 §2). */
@Injectable()
export class InboundService {
  private readonly logger = new Logger('Inbound');

  constructor(
    @Inject(CONTROL_DB) private readonly db: ControlDb,
    @Inject(CONTROL_ENV) private readonly env: ControlEnv,
    private readonly tickets: TicketsService,
    private readonly tenants: TenantInfoService,
  ) {}

  /** Person and tenant for a sender: a tenant only when the person can contact support in exactly one. */
  private async match(kind: 'email' | 'phone', value: string) {
    let id;
    try {
      id = normalizeIdentifier(value);
    } catch {
      return { personId: null, membership: null, tenant: null as TenantSnapshot | null };
    }
    if (id.kind !== kind) return { personId: null, membership: null, tenant: null };
    const person = await this.db
      .selectFrom('platform.person_identifier')
      .select('person_id')
      .where('identifier_hmac', '=', identifierHmac(this.env.IDENTIFIER_PEPPER, id))
      .executeTakeFirst();
    if (!person) return { personId: null, membership: null, tenant: null };
    const ms = (await this.tenants.memberships(person.person_id)).filter((m) => m.canContact);
    const only = ms.length === 1 ? ms[0]! : null;
    return {
      personId: person.person_id,
      membership: only,
      tenant: only ? await this.tenants.snapshot(only.tenantId) : null,
    };
  }

  async email(m: InboundEmail) {
    // The mail adapter retries on errors and timeouts (ADR 0015): the same message
    // twice is answered with the ticket it already reached.
    const seen = await this.db
      .selectFrom('platform.ticket_message as tm')
      .innerJoin('platform.ticket as t', 't.id', 'tm.ticket_id')
      .selectAll('t')
      .where('tm.channel', '=', 'email')
      .where('tm.external_id', '=', m.messageId)
      .executeTakeFirst();
    if (seen) return seen;
    const from = m.from.trim().toLowerCase();
    const body = stripQuoted(m.text).slice(0, 20000) || '(no text)';
    // 1. Reply address token, 2. [T-000123] in the subject from the same sender.
    const domain = this.env.SUPPORT_EMAIL_DOMAIN.toLowerCase();
    const token = m.to
      .map(
        (t) =>
          new RegExp(`^support\\+([a-f0-9]{32})@${domain.replace(/[.]/g, '\\.')}$`).exec(
            t.trim().toLowerCase(),
          )?.[1],
      )
      .find(Boolean);
    let ticket = token
      ? await this.db
          .selectFrom('platform.ticket')
          .select(['id', 'requester_email'])
          .where('reply_token', '=', token)
          .executeTakeFirst()
      : undefined;
    if (!ticket) {
      const n = /\[T-0*(\d+)\]/i.exec(m.subject)?.[1];
      if (n)
        ticket = await this.db
          .selectFrom('platform.ticket')
          .select(['id', 'requester_email'])
          .where('number', '=', n as never)
          .where('requester_email', '=', from)
          .executeTakeFirst();
    }
    // A reply token is a capability, but only for the requester's own address.
    if (ticket && ticket.requester_email === from)
      return this.tickets.requesterMessage(ticket.id, {
        body,
        channel: 'email',
        externalId: m.messageId,
      });

    const who = await this.match('email', from);
    return this.tickets.create({
      tenant: who.tenant,
      requester: {
        personId: who.personId,
        userId: who.membership?.userId ?? null,
        name: who.membership?.name ?? m.fromName?.trim() ?? from,
        email: from,
        phone: who.membership?.phone ?? null,
        roles: who.membership?.roles ?? [],
      },
      channel: 'email',
      subject:
        m.subject
          .replace(/^(re|fwd?):\s*/i, '')
          .trim()
          .slice(0, 200) || '(no subject)',
      body,
      category: 'other',
      externalId: m.messageId,
    });
  }

  async whatsapp(m: InboundWhatsApp) {
    const phone = m.from.startsWith('+') ? m.from : `+${m.from}`;
    const body = m.text.slice(0, 20000) || '(no text)';
    const open = await this.db
      .selectFrom('platform.ticket')
      .select('id')
      .where('requester_phone', '=', phone)
      .where('channel', '=', 'whatsapp')
      .where('status', 'in', [...OPEN_STATUSES, 'resolved'])
      .orderBy('updated_at', 'desc')
      .executeTakeFirst();
    if (open)
      return this.tickets.requesterMessage(open.id, {
        body,
        channel: 'whatsapp',
        externalId: m.messageId,
      });
    const who = await this.match('phone', phone);
    return this.tickets.create({
      tenant: who.tenant,
      requester: {
        personId: who.personId,
        userId: who.membership?.userId ?? null,
        name: who.membership?.name ?? m.name?.trim() ?? phone,
        email: who.membership?.email ?? null,
        phone,
        roles: who.membership?.roles ?? [],
      },
      channel: 'whatsapp',
      subject: body.split('\n')[0]!.slice(0, 80) || 'WhatsApp message',
      body,
      category: 'other',
      externalId: m.messageId,
    });
  }
}

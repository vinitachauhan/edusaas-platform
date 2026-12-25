import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Ip,
  Logger,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { z } from '@edusaas/config';
import {
  AppError,
  parse,
  type RateLimiter,
  tooManyRequests,
  unauthorized,
  uuid,
} from '@edusaas/http';
import { CONTROL_ENV, type ControlEnv } from '../env';
import { Public } from '../infra/decorators';
import { RATE_LIMITER } from '../infra/tokens';
import { EscalationService } from './escalation.service';
import { InboundService } from './inbound.service';
import { hmacMatches, jiraCategory, linearCategory } from './infra';
import { TicketsService } from './tickets.service';

const notConfigured = (what: string) =>
  new AppError(503, 'not_configured', `${what} is not configured`);

function raw(req: RawBodyRequest<Request>): Buffer {
  if (!req.rawBody) throw new AppError(400, 'no_body', 'A request body is required');
  return req.rawBody;
}

function json<T>(body: Buffer): T {
  try {
    return JSON.parse(body.toString('utf8')) as T;
  } catch {
    throw new AppError(400, 'invalid_json', 'The body is not valid JSON');
  }
}

const header = (req: Request, name: string) => {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
};

/**
 * Signed callbacks into support (ADR 0006 §2, §6). Every signature is checked against
 * the exact bytes received; a channel without a configured secret refuses everything.
 */
@Public()
@Controller('v1/support-hooks')
export class SupportWebhooksController {
  private readonly logger = new Logger('SupportHooks');

  constructor(
    @Inject(CONTROL_ENV) private readonly env: ControlEnv,
    private readonly inbound: InboundService,
    private readonly escalation: EscalationService,
  ) {}

  /**
   * Inbound email, provider-neutral: the mail adapter (SES/Postmark, Phase 13) posts
   * `{from, fromName, to[], subject, text, messageId}` signed with SUPPORT_INBOUND_SECRET
   * in `X-EduSaaS-Signature: sha256=<hex>`.
   */
  @Post('email')
  @HttpCode(200)
  async email(@Req() req: RawBodyRequest<Request>) {
    const secret = this.env.SUPPORT_INBOUND_SECRET;
    if (!secret) throw notConfigured('Inbound email');
    const body = raw(req);
    if (!hmacMatches(secret, body, header(req, 'x-edusaas-signature'), 'sha256='))
      throw unauthorized();
    const m = parse(
      z.object({
        from: z.string().email().max(254),
        fromName: z.string().max(200).nullable().optional(),
        to: z.array(z.string().max(254)).min(1).max(50),
        subject: z.string().max(1000),
        text: z.string().max(200_000),
        messageId: z.string().min(1).max(500),
      }),
      json<unknown>(body),
    );
    const t = await this.inbound.email(m);
    return { ticketId: t.id };
  }

  /** WhatsApp Cloud API subscription check. */
  @Get('whatsapp')
  verify(@Query() q: Record<string, string>) {
    const token = this.env.WHATSAPP_VERIFY_TOKEN;
    if (!token) throw notConfigured('WhatsApp');
    if (q['hub.mode'] !== 'subscribe' || q['hub.verify_token'] !== token) throw unauthorized();
    return q['hub.challenge'] ?? '';
  }

  /** WhatsApp Cloud API messages, signed with the app secret (`X-Hub-Signature-256`). */
  @Post('whatsapp')
  @HttpCode(200)
  async whatsapp(@Req() req: RawBodyRequest<Request>) {
    const secret = this.env.WHATSAPP_APP_SECRET;
    if (!secret) throw notConfigured('WhatsApp');
    const body = raw(req);
    if (!hmacMatches(secret, body, header(req, 'x-hub-signature-256'), 'sha256='))
      throw unauthorized();
    const payload = json<{
      entry?: Array<{
        changes?: Array<{
          value?: {
            contacts?: Array<{ wa_id?: string; profile?: { name?: string } }>;
            messages?: Array<{
              id?: string;
              from?: string;
              type?: string;
              text?: { body?: string };
            }>;
          };
        }>;
      }>;
    }>(body);
    let handled = 0;
    for (const e of payload.entry ?? [])
      for (const c of e.changes ?? []) {
        const v = c.value;
        for (const msg of v?.messages ?? []) {
          if (!msg.id || !msg.from) continue;
          const name = v?.contacts?.find((x) => x.wa_id === msg.from)?.profile?.name ?? null;
          const text =
            msg.type === 'text'
              ? (msg.text?.body ?? '')
              : `(${msg.type ?? 'unknown'} message: open WhatsApp to view)`;
          try {
            await this.inbound.whatsapp({ from: msg.from, name, text, messageId: msg.id });
            handled++;
          } catch (err) {
            // Meta retries a failed delivery; log and carry on with the rest.
            this.logger.error(`WhatsApp message ${msg.id} failed: ${(err as Error).message}`);
          }
        }
      }
    return { handled };
  }

  /** Linear issue webhooks (`Linear-Signature: <hex>`). */
  @Post('linear')
  @HttpCode(200)
  async linear(@Req() req: RawBodyRequest<Request>) {
    const secret = this.env.LINEAR_WEBHOOK_SECRET;
    if (!secret) throw notConfigured('Linear webhooks');
    const body = raw(req);
    if (!hmacMatches(secret, body, header(req, 'linear-signature'))) throw unauthorized();
    const p = json<{
      type?: string;
      data?: { id?: string; title?: string; state?: { name?: string; type?: string } };
    }>(body);
    if (p.type !== 'Issue' || !p.data?.id || !p.data.state?.type) return { matched: false };
    return this.escalation.apply('linear', {
      externalId: p.data.id,
      title: p.data.title,
      status: p.data.state.name ?? p.data.state.type,
      category: linearCategory(p.data.state.type),
    });
  }

  /** Jira issue webhooks (`X-Hub-Signature: sha256=<hex>`). */
  @Post('jira')
  @HttpCode(200)
  async jira(@Req() req: RawBodyRequest<Request>) {
    const secret = this.env.JIRA_WEBHOOK_SECRET;
    if (!secret) throw notConfigured('Jira webhooks');
    const body = raw(req);
    if (!hmacMatches(secret, body, header(req, 'x-hub-signature'), 'sha256=')) throw unauthorized();
    const p = json<{
      issue?: {
        id?: string;
        fields?: {
          summary?: string;
          status?: { name?: string; statusCategory?: { key?: string } };
        };
      };
    }>(body);
    const st = p.issue?.fields?.status;
    if (!p.issue?.id || !st?.statusCategory?.key) return { matched: false };
    return this.escalation.apply('jira', {
      externalId: p.issue.id,
      title: p.issue.fields?.summary,
      status: st.name ?? st.statusCategory.key,
      category: jiraCategory(st.statusCategory.key),
    });
  }
}

/** Rating a resolved request from the link in the email (no sign-in; the token is the capability). */
@Public()
@Controller('v1/public/csat')
export class CsatController {
  constructor(
    private readonly tickets: TicketsService,
    @Inject(RATE_LIMITER) private readonly limiter: RateLimiter,
  ) {}

  @Post()
  @HttpCode(204)
  async rate(@Body() body: unknown, @Ip() ip: string) {
    const r = await this.limiter.hit(`csat:${ip}`, 20, 3600);
    if (!r.allowed) throw tooManyRequests(r.retryAfterSeconds);
    const b = parse(
      z.object({
        ticketId: uuid,
        token: z.string().min(20).max(100),
        score: z.number().int().min(1).max(5),
        comment: z.string().trim().max(2000).nullable().default(null),
      }),
      body,
    );
    await this.tickets.rate(b.ticketId, { token: b.token }, b.score, b.comment);
  }
}

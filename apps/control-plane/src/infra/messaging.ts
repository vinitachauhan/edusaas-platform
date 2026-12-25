import { z } from '@edusaas/config';
import { ProviderError, type Providers, providersFromEnv } from '@edusaas/messaging';
import type { BillingMessage, BillingSender, BillingTemplate } from '../billing/infra';
import { LogBillingSender } from '../billing/infra';
import type { SupportMessage, SupportSender, SupportTemplate } from '../support/infra';
import { LogSupportSender } from '../support/infra';

const json = (name: string) =>
  z
    .string()
    .default('{}')
    .transform((v, c) => {
      try {
        return JSON.parse(v) as Record<string, unknown>;
      } catch {
        c.addIssue({ code: 'custom', message: `${name} must be JSON` });
        return z.NEVER;
      }
    });

/** Control-plane message settings (ADR 0011 §4): the platform's own SES, SMS and WhatsApp accounts. */
export const controlMessagingEnv = {
  /** `log` keeps messages in memory and logs them (local, dev, test); `providers` sends. */
  MESSAGE_SENDER: z.enum(['log', 'providers']).default('log'),
  EMAIL_PROVIDER: z.enum(['log', 'ses']).optional(),
  SES_REGION: z.string().optional(),
  EMAIL_FROM: z.string().optional(),
  SES_CONFIGURATION_SET: z.string().optional(),
  SMS_PROVIDER_IN: z.enum(['none', 'msg91']).optional(),
  MSG91_AUTH_KEY: z.string().optional(),
  MSG91_SENDER: z.string().optional(),
  SMS_PROVIDER_INTL: z.enum(['none', 'twilio']).optional(),
  TWILIO_ACCOUNT_SID: z.string().optional(),
  TWILIO_AUTH_TOKEN: z.string().optional(),
  TWILIO_FROM: z.string().optional(),
  TWILIO_MESSAGING_SERVICE_SID: z.string().optional(),
  WHATSAPP_PROVIDER: z.enum(['none', 'meta']).optional(),
  WHATSAPP_ACCESS_TOKEN: z.string().optional(),
  WHATSAPP_PHONE_NUMBER_ID: z.string().optional(),
  /** The platform's DLT entity, header and template ids for billing SMS (India). */
  SMS_DLT_ENTITY_ID: z.string().optional(),
  SMS_DLT_SENDER: z.string().optional(),
  SMS_DLT_TEMPLATES: json('SMS_DLT_TEMPLATES'),
  /** Approved WhatsApp templates: {"payment_failed": {"name": "...", "language": "en"}}. */
  WHATSAPP_TEMPLATES: json('WHATSAPP_TEMPLATES'),
};

type MessagingEnv = {
  APP_ENV: string;
  MESSAGE_SENDER: 'log' | 'providers';
  SMS_DLT_ENTITY_ID?: string;
  SMS_DLT_SENDER?: string;
  SMS_DLT_TEMPLATES: Record<string, unknown>;
  WHATSAPP_TEMPLATES: Record<string, unknown>;
} & Parameters<typeof providersFromEnv>[0];

interface Rendered {
  subject: string;
  text: string;
  /** Short text for SMS (must match the DLT template in India). */
  sms: string;
  /** WhatsApp template body variables, in order. */
  whatsapp: string[];
}

const v = (p: Record<string, string>, k: string) => p[k] ?? '';
const org = (p: Record<string, string>) => v(p, 'organisation') || 'your organisation';
const make = (subject: string, text: string, sms: string, whatsapp: string[]): Rendered => ({
  subject,
  text,
  sms,
  whatsapp,
});

const BILLING: Record<BillingTemplate, (p: Record<string, string>) => Rendered> = {
  trial_ending: (p) =>
    make(
      `Your EduSaaS trial ends on ${v(p, 'endsOn')}`,
      `The EduSaaS trial for ${org(p)} ends on ${v(p, 'endsOn')}. Choose a plan in Settings > Billing to keep using it without interruption.`,
      `EduSaaS: the trial for ${org(p)} ends on ${v(p, 'endsOn')}. Choose a plan in Settings > Billing.`,
      [org(p), v(p, 'endsOn')],
    ),
  trial_ended: (p) =>
    make(
      'Your EduSaaS trial has ended',
      `The EduSaaS trial for ${org(p)} has ended. Choose a plan in Settings > Billing to continue.`,
      `EduSaaS: the trial for ${org(p)} has ended. Choose a plan to continue.`,
      [org(p)],
    ),
  payment_received: (p) =>
    make(
      `Payment received${p.invoice ? `: invoice ${p.invoice}` : ''}`,
      `Thank you. We received the payment for ${org(p)}${p.invoice ? ` (invoice ${p.invoice})` : ''}. The invoice is in Settings > Billing.`,
      `EduSaaS: payment received for ${org(p)}${p.invoice ? `, invoice ${p.invoice}` : ''}. Thank you.`,
      [org(p), v(p, 'invoice')],
    ),
  payment_failed: (p) =>
    make(
      'Payment failed',
      `The payment for ${org(p)} did not go through. Update the payment method or pay the open invoice in Settings > Billing.`,
      `EduSaaS: the payment for ${org(p)} failed. Please pay the open invoice in Settings > Billing.`,
      [org(p)],
    ),
  read_only: (p) =>
    make(
      'EduSaaS is now read-only',
      `Because payment is overdue, EduSaaS for ${org(p)} is read-only. Pay the open invoice in Settings > Billing to restore full access.`,
      `EduSaaS for ${org(p)} is read-only until the overdue invoice is paid.`,
      [org(p)],
    ),
  suspended: (p) =>
    make(
      'EduSaaS access suspended',
      `EduSaaS for ${org(p)} is suspended for non-payment. Pay the open invoice to restore access; your data is kept.`,
      `EduSaaS for ${org(p)} is suspended. Pay the open invoice to restore access.`,
      [org(p)],
    ),
  upgrade_required: (p) =>
    make(
      'Your organisation has outgrown its plan',
      `${org(p)} is above its plan's limits. Choose a larger plan in Settings > Billing.`,
      `EduSaaS: ${org(p)} is above its plan limits. Choose a larger plan.`,
      [org(p)],
    ),
  renewal_needs_quote: (p) =>
    make(
      'Renewal needs a new quote',
      `The plan for ${org(p)} needs a custom price at renewal. Our team will contact you, or reply to this email.`,
      `EduSaaS: the renewal for ${org(p)} needs a new quote. We will contact you.`,
      [org(p)],
    ),
};

const SUPPORT: Record<SupportTemplate, (p: Record<string, string>) => Rendered> = {
  ticket_received: (p) =>
    make(
      `[${v(p, 'number')}] ${v(p, 'subject')}`,
      `Hello ${v(p, 'name')},\n\nWe received your request ${v(p, 'number')} and will reply soon. Reply to this email to add more detail.`,
      '',
      [v(p, 'name'), v(p, 'number')],
    ),
  ticket_reply: (p) =>
    make(
      `[${v(p, 'number')}] ${v(p, 'subject')}`,
      `${v(p, 'body') || 'There is a new reply on your request.'}\n\nReply to this email to answer.`,
      '',
      [v(p, 'number'), v(p, 'body')],
    ),
  ticket_resolved: (p) =>
    make(
      `[${v(p, 'number')}] Resolved: ${v(p, 'subject')}`,
      `Your request ${v(p, 'number')} is resolved. Reply within 7 days to reopen it.`,
      '',
      [v(p, 'number')],
    ),
  sla_breach: (p) =>
    make(
      `SLA breach: ${v(p, 'number')}`,
      `Ticket ${v(p, 'number')} (${v(p, 'subject')}) has passed its ${v(p, 'kind') || 'response'} target.`,
      '',
      [v(p, 'number')],
    ),
  announcement: (p) =>
    make(v(p, 'title') || 'EduSaaS announcement', v(p, 'body'), '', [v(p, 'title')]),
  data_request_update: (p) =>
    make(
      'Your data request',
      `Your data request is now: ${v(p, 'status') || 'updated'}. ${v(p, 'note')}`.trim(),
      '',
      [v(p, 'status')],
    ),
};

class ProviderSender {
  constructor(
    private readonly providers: Providers,
    private readonly env: MessagingEnv,
  ) {}

  async deliver(channel: 'email' | 'sms' | 'whatsapp', to: string, template: string, r: Rendered) {
    if (channel === 'email') {
      if (!this.providers.email) throw new ProviderError('email', 'No email provider', true);
      await this.providers.email.sendEmail({ to, subject: r.subject, text: r.text });
      return;
    }
    if (channel === 'sms') {
      if (!this.providers.sms) throw new ProviderError('sms', 'No SMS provider', true);
      const templateId = this.env.SMS_DLT_TEMPLATES[template];
      if (to.startsWith('+91') && typeof templateId !== 'string') return; // No DLT registration: not sent.
      await this.providers.sms.sendSms({
        to,
        text: r.sms || r.text.slice(0, 300),
        ...(typeof templateId === 'string'
          ? {
              dlt: {
                templateId,
                entityId: this.env.SMS_DLT_ENTITY_ID ?? null,
                senderId: this.env.SMS_DLT_SENDER ?? null,
              },
            }
          : {}),
      });
      return;
    }
    const t = this.env.WHATSAPP_TEMPLATES[template] as
      { name?: string; language?: string } | undefined;
    if (!this.providers.whatsapp || !t?.name) return; // No approved template: WhatsApp is skipped.
    await this.providers.whatsapp.sendWhatsApp({
      to,
      template: { name: t.name, language: t.language ?? 'en' },
      params: r.whatsapp,
    });
  }
}

export class ProviderBillingSender extends ProviderSender implements BillingSender {
  send(m: BillingMessage) {
    return this.deliver(m.channel, m.to, m.template, BILLING[m.template](m.params));
  }
}

export class ProviderSupportSender extends ProviderSender implements SupportSender {
  send(m: SupportMessage) {
    const r = SUPPORT[m.template](m.params);
    return this.deliver(m.channel, m.to, m.template, r);
  }
}

/** Log senders in local, dev and test; real providers when MESSAGE_SENDER=providers. */
export function sendersFromEnv(env: MessagingEnv): {
  billing: BillingSender;
  support: SupportSender;
} {
  if (env.MESSAGE_SENDER !== 'providers') {
    if (env.APP_ENV === 'production' || env.APP_ENV === 'staging')
      throw new Error('MESSAGE_SENDER=log is not allowed in staging or production');
    return { billing: new LogBillingSender(), support: new LogSupportSender() };
  }
  const providers = providersFromEnv(env);
  return {
    billing: new ProviderBillingSender(providers, env),
    support: new ProviderSupportSender(providers, env),
  };
}

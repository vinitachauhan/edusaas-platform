import { SendEmailCommand, SESv2Client } from '@aws-sdk/client-sesv2';

/**
 * Message providers (ADR 0011 §4). Each one sends a message whose text is already
 * written; the apps own their templates. They follow each provider's documented
 * API and have not been run against live accounts.
 */

export interface Attachment {
  filename: string;
  contentType: string;
  content: Uint8Array;
}

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  attachments?: readonly Attachment[];
}

export interface SmsMessage {
  /** E.164, e.g. +919812345678. */
  to: string;
  text: string;
  /** India: the DLT registration the text matches. */
  dlt?: { templateId: string; entityId?: string | null; senderId?: string | null };
}

export interface WhatsAppMessage {
  to: string;
  template: { name: string; language: string };
  /** The template's body variables, in order. */
  params: readonly string[];
}

export interface EmailProvider {
  sendEmail(m: EmailMessage): Promise<void>;
}
export interface SmsProvider {
  sendSms(m: SmsMessage): Promise<void>;
}
export interface WhatsAppProvider {
  sendWhatsApp(m: WhatsAppMessage): Promise<void>;
}

export class ProviderError extends Error {
  constructor(
    readonly provider: string,
    message: string,
    /** A permanent failure (bad number, rejected template): retrying will not help. */
    readonly permanent = false,
  ) {
    super(`${provider}: ${message}`);
  }
}

async function check(provider: string, res: Response): Promise<void> {
  if (res.ok) return;
  const text = (await res.text().catch(() => '')).slice(0, 300);
  throw new ProviderError(
    provider,
    `HTTP ${res.status} ${text}`,
    res.status >= 400 && res.status < 500 && res.status !== 429,
  );
}

// ---------------------------------------------------------------- email

/** Amazon SES (SESv2 SendEmail, simple content with attachments). */
export class SesEmailProvider implements EmailProvider {
  private readonly client: SESv2Client;

  constructor(
    private readonly opts: { region: string; from: string; configurationSet?: string | null },
    client?: SESv2Client,
  ) {
    this.client = client ?? new SESv2Client({ region: opts.region });
  }

  async sendEmail(m: EmailMessage): Promise<void> {
    await this.client.send(
      new SendEmailCommand({
        FromEmailAddress: this.opts.from,
        Destination: { ToAddresses: [m.to] },
        ...(this.opts.configurationSet ? { ConfigurationSetName: this.opts.configurationSet } : {}),
        Content: {
          Simple: {
            Subject: { Data: m.subject, Charset: 'UTF-8' },
            Body: { Text: { Data: m.text, Charset: 'UTF-8' } },
            ...(m.attachments?.length
              ? {
                  Attachments: m.attachments.map((a) => ({
                    FileName: a.filename,
                    ContentType: a.contentType,
                    RawContent: a.content,
                    ContentDisposition: 'ATTACHMENT' as const,
                  })),
                }
              : {}),
          },
        },
      }),
    );
  }
}

// ---------------------------------------------------------------- SMS

/** MSG91 (India): the rendered text with its DLT template id, entity id and header. */
export class Msg91SmsProvider implements SmsProvider {
  constructor(
    private readonly opts: { authKey: string; defaultSender?: string | null },
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async sendSms(m: SmsMessage): Promise<void> {
    if (!m.dlt?.templateId)
      throw new ProviderError('msg91', 'Indian SMS need a DLT template id', true);
    const sender = m.dlt.senderId ?? this.opts.defaultSender;
    if (!sender) throw new ProviderError('msg91', 'No sender header configured', true);
    const q = new URLSearchParams({
      authkey: this.opts.authKey,
      mobiles: m.to.replace(/^\+/, ''),
      message: m.text,
      sender,
      route: '4',
      country: '0',
      DLT_TE_ID: m.dlt.templateId,
      ...(m.dlt.entityId ? { PE_ID: m.dlt.entityId } : {}),
      unicode: [...m.text].some((c) => c.charCodeAt(0) > 0x7f) ? '1' : '0',
    });
    const res = await this.fetchImpl(`https://api.msg91.com/api/sendhttp.php?${q.toString()}`);
    await check('msg91', res);
  }
}

/** Twilio Programmable Messaging (US and elsewhere). */
export class TwilioSmsProvider implements SmsProvider {
  constructor(
    private readonly opts: {
      accountSid: string;
      authToken: string;
      from?: string | null;
      messagingServiceSid?: string | null;
    },
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async sendSms(m: SmsMessage): Promise<void> {
    const form = new URLSearchParams({ To: m.to, Body: m.text });
    if (this.opts.messagingServiceSid)
      form.set('MessagingServiceSid', this.opts.messagingServiceSid);
    else if (this.opts.from) form.set('From', this.opts.from);
    else throw new ProviderError('twilio', 'No sender number configured', true);
    const res = await this.fetchImpl(
      `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(this.opts.accountSid)}/Messages.json`,
      {
        method: 'POST',
        headers: {
          authorization: `Basic ${Buffer.from(`${this.opts.accountSid}:${this.opts.authToken}`).toString('base64')}`,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: form.toString(),
      },
    );
    await check('twilio', res);
  }
}

/** Indian numbers go through the DLT provider, the rest through the other one. */
export class CountryRoutedSms implements SmsProvider {
  constructor(
    private readonly india: SmsProvider | null,
    private readonly rest: SmsProvider | null,
  ) {}

  async sendSms(m: SmsMessage): Promise<void> {
    const p = m.to.startsWith('+91') ? this.india : this.rest;
    if (!p) throw new ProviderError('sms', `No SMS provider for ${m.to.slice(0, 3)}`, true);
    await p.sendSms(m);
  }
}

// ---------------------------------------------------------------- WhatsApp

/** Meta WhatsApp Cloud API: template messages only (business-initiated). */
export class MetaWhatsAppProvider implements WhatsAppProvider {
  constructor(
    private readonly opts: { accessToken: string; phoneNumberId: string; apiVersion?: string },
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async sendWhatsApp(m: WhatsAppMessage): Promise<void> {
    const res = await this.fetchImpl(
      `https://graph.facebook.com/${this.opts.apiVersion ?? 'v21.0'}/${encodeURIComponent(this.opts.phoneNumberId)}/messages`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.opts.accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          to: m.to.replace(/^\+/, ''),
          type: 'template',
          template: {
            name: m.template.name,
            language: { code: m.template.language },
            ...(m.params.length
              ? {
                  components: [
                    {
                      type: 'body',
                      parameters: m.params.map((text) => ({ type: 'text', text })),
                    },
                  ],
                }
              : {}),
          },
        }),
      },
    );
    await check('whatsapp', res);
  }
}

// ---------------------------------------------------------------- log

/** Local, dev and test (apps refuse it in staging and production). */
export class LogProviders implements EmailProvider, SmsProvider, WhatsAppProvider {
  readonly emails: EmailMessage[] = [];
  readonly sms: SmsMessage[] = [];
  readonly whatsapp: WhatsAppMessage[] = [];

  async sendEmail(m: EmailMessage): Promise<void> {
    this.emails.push(m);
  }
  async sendSms(m: SmsMessage): Promise<void> {
    this.sms.push(m);
  }
  async sendWhatsApp(m: WhatsAppMessage): Promise<void> {
    this.whatsapp.push(m);
  }
}

// ---------------------------------------------------------------- from environment

export interface ProviderEnv {
  EMAIL_PROVIDER?: 'log' | 'ses';
  SES_REGION?: string;
  EMAIL_FROM?: string;
  SES_CONFIGURATION_SET?: string;
  SMS_PROVIDER_IN?: 'none' | 'msg91';
  MSG91_AUTH_KEY?: string;
  MSG91_SENDER?: string;
  SMS_PROVIDER_INTL?: 'none' | 'twilio';
  TWILIO_ACCOUNT_SID?: string;
  TWILIO_AUTH_TOKEN?: string;
  TWILIO_FROM?: string;
  TWILIO_MESSAGING_SERVICE_SID?: string;
  WHATSAPP_PROVIDER?: 'none' | 'meta';
  WHATSAPP_ACCESS_TOKEN?: string;
  WHATSAPP_PHONE_NUMBER_ID?: string;
}

export interface Providers {
  email: EmailProvider | null;
  sms: SmsProvider | null;
  whatsapp: WhatsAppProvider | null;
}

const need = (env: ProviderEnv, key: keyof ProviderEnv): string => {
  const v = env[key];
  if (!v) throw new Error(`${key} is required for the configured message provider`);
  return v;
};

/** Builds the real providers the environment names; a missing secret is a startup error. */
export function providersFromEnv(env: ProviderEnv): Providers {
  const email =
    env.EMAIL_PROVIDER === 'ses'
      ? new SesEmailProvider({
          region: need(env, 'SES_REGION'),
          from: need(env, 'EMAIL_FROM'),
          configurationSet: env.SES_CONFIGURATION_SET ?? null,
        })
      : null;
  const india =
    env.SMS_PROVIDER_IN === 'msg91'
      ? new Msg91SmsProvider({
          authKey: need(env, 'MSG91_AUTH_KEY'),
          defaultSender: env.MSG91_SENDER ?? null,
        })
      : null;
  const intl =
    env.SMS_PROVIDER_INTL === 'twilio'
      ? new TwilioSmsProvider({
          accountSid: need(env, 'TWILIO_ACCOUNT_SID'),
          authToken: need(env, 'TWILIO_AUTH_TOKEN'),
          from: env.TWILIO_FROM ?? null,
          messagingServiceSid: env.TWILIO_MESSAGING_SERVICE_SID ?? null,
        })
      : null;
  const whatsapp =
    env.WHATSAPP_PROVIDER === 'meta'
      ? new MetaWhatsAppProvider({
          accessToken: need(env, 'WHATSAPP_ACCESS_TOKEN'),
          phoneNumberId: need(env, 'WHATSAPP_PHONE_NUMBER_ID'),
        })
      : null;
  return { email, sms: india || intl ? new CountryRoutedSms(india, intl) : null, whatsapp };
}

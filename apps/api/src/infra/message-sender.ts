import { Logger } from '@nestjs/common';
import {
  type Attachment,
  generateVapidKeys,
  LogPushSender,
  ProviderError,
  type Providers,
  providersFromEnv,
  type PushSender,
  type VapidKeys,
  WebPushSender,
} from '@edusaas/messaging';
import type { ApiEnv } from '../env';
import { render, type Template } from '../notifications/templates';

export interface OutgoingMessage {
  channel: 'sms' | 'email' | 'whatsapp';
  to: string;
  template: Template;
  params: Record<string, string>;
  /** An organisation's own DLT registration for this SMS (ADR 0011 §4). */
  dlt?: { templateId: string; entityId?: string | null; senderId?: string | null };
  /** An organisation's approved WhatsApp template for this message. */
  whatsappTemplate?: { name: string; language: string };
  attachments?: readonly Attachment[];
}

/** Sends one message on one channel; throws ProviderError on failure. */
export interface MessageSender {
  send(message: OutgoingMessage): Promise<void>;
}

export const MESSAGE_SENDER = Symbol('MESSAGE_SENDER');
export const PUSH_SENDER = Symbol('PUSH_SENDER');
export const VAPID_KEYS = Symbol('VAPID_KEYS');
export { ProviderError };

/** Local, dev and test only (refused in staging/production): logs the whole message, code included, and keeps the last ones in memory for tests. */
export class LogMessageSender implements MessageSender {
  private readonly logger = new Logger('Messages');
  readonly sent: OutgoingMessage[] = [];
  /** Recipients whose messages fail, to test retries and refunds. */
  readonly failing = new Set<string>();

  async send(message: OutgoingMessage): Promise<void> {
    if (this.failing.has(message.to)) throw new ProviderError('log', 'simulated failure');
    this.sent.push(message);
    if (this.sent.length > 500) this.sent.shift();
    this.logger.log(
      `[${message.channel}] ${message.template} → ${message.to} ${JSON.stringify(message.params)}`,
    );
  }

  lastTo(to: string): OutgoingMessage | undefined {
    return [...this.sent].reverse().find((m) => m.to === to);
  }
}

/** Real providers (SES, MSG91/Twilio, WhatsApp Cloud), chosen by the environment. */
export class ProviderMessageSender implements MessageSender {
  constructor(
    private readonly providers: Providers,
    private readonly platformDlt: {
      entityId?: string;
      sender?: string;
      templates: Record<string, string>;
    },
  ) {}

  async send(m: OutgoingMessage): Promise<void> {
    const r = render(m.template, m.params);
    if (m.channel === 'email') {
      if (!this.providers.email) throw new ProviderError('email', 'No email provider', true);
      await this.providers.email.sendEmail({
        to: m.to,
        subject: r.subject,
        text: r.text,
        attachments: m.attachments,
      });
    } else if (m.channel === 'sms') {
      if (!this.providers.sms) throw new ProviderError('sms', 'No SMS provider', true);
      const platform = this.platformDlt.templates[m.template];
      const dlt =
        m.dlt ??
        (platform
          ? {
              templateId: platform,
              entityId: this.platformDlt.entityId ?? null,
              senderId: this.platformDlt.sender ?? null,
            }
          : undefined);
      await this.providers.sms.sendSms({ to: m.to, text: r.sms, dlt });
    } else {
      if (!this.providers.whatsapp)
        throw new ProviderError('whatsapp', 'No WhatsApp provider', true);
      await this.providers.whatsapp.sendWhatsApp({
        to: m.to,
        template: m.whatsappTemplate ?? { name: m.template, language: 'en' },
        params: r.whatsapp,
      });
    }
  }
}

export function messageSenderFromEnv(env: ApiEnv): MessageSender {
  if (env.MESSAGE_SENDER === 'log') return new LogMessageSender();
  return new ProviderMessageSender(providersFromEnv(env), {
    entityId: env.SMS_DLT_ENTITY_ID,
    sender: env.SMS_DLT_SENDER,
    templates: env.SMS_DLT_TEMPLATES,
  });
}

/** The region's VAPID keys; local and test runs get a fresh pair at start-up. */
export function vapidFromEnv(env: ApiEnv): VapidKeys {
  if (env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY)
    return {
      publicKey: env.VAPID_PUBLIC_KEY,
      privateKey: env.VAPID_PRIVATE_KEY,
      subject: env.VAPID_SUBJECT,
    };
  return generateVapidKeys(env.VAPID_SUBJECT);
}

export function pushSenderFromEnv(env: ApiEnv, keys: VapidKeys): PushSender {
  return env.MESSAGE_SENDER === 'log' ? new LogPushSender() : new WebPushSender(keys);
}

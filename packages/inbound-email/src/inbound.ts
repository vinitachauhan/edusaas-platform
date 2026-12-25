import { createHmac } from 'node:crypto';
import { parseEmail } from './parse';

/**
 * Support inbound email (ADR 0006 §2, built in Phase 13): SES stores each message in
 * S3 and invokes this. It posts the provider-neutral body the control plane expects to
 * `POST /v1/support-hooks/email`, signed with SUPPORT_INBOUND_SECRET.
 *
 * Errors worth retrying (5xx, network) throw, so Lambda retries the invocation; the
 * control plane answers a repeated message id with the ticket it already reached.
 * Messages that can never succeed (spam, virus, auto-replies, no sender) are dropped
 * and logged by SES message id only: no addresses or content in logs.
 */

/** The parts of the SES receipt event this uses. */
export interface SesEvent {
  Records: Array<{
    ses: {
      mail: { messageId: string };
      receipt: {
        recipients: string[];
        spamVerdict?: { status: string };
        virusVerdict?: { status: string };
      };
    };
  }>;
}

export interface InboundDeps {
  /** The raw message SES stored, by its SES message id. */
  readMessage(sesMessageId: string): Promise<Buffer>;
  secret(): Promise<string>;
  post(url: string, body: string, headers: Record<string, string>): Promise<{ status: number }>;
  log(entry: Record<string, unknown>): void;
}

export type Outcome = 'posted' | 'spam' | 'virus' | 'automatic' | 'no_sender' | 'refused';

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) : s);

export function createInboundHandler(endpoint: string, deps: InboundDeps) {
  return async (event: SesEvent): Promise<Outcome[]> => {
    const outcomes: Outcome[] = [];
    for (const { ses } of event.Records) {
      const id = ses.mail.messageId;
      const done = (outcome: Outcome, extra: Record<string, unknown> = {}) => {
        deps.log({ sesMessageId: id, outcome, ...extra });
        outcomes.push(outcome);
      };
      if (ses.receipt.virusVerdict?.status === 'FAIL') {
        done('virus');
        continue;
      }
      if (ses.receipt.spamVerdict?.status === 'FAIL') {
        done('spam');
        continue;
      }
      const mail = parseEmail(await deps.readMessage(id));
      if (mail.automatic) {
        done('automatic');
        continue;
      }
      if (!mail.from) {
        done('no_sender');
        continue;
      }
      const body = JSON.stringify({
        from: mail.from,
        fromName: mail.fromName ? clip(mail.fromName, 200) : null,
        to: ses.receipt.recipients.slice(0, 50),
        subject: clip(mail.subject, 1000),
        text: clip(mail.text, 200_000),
        messageId: clip(mail.messageId ?? `ses:${id}`, 500),
      });
      const signature = `sha256=${createHmac('sha256', await deps.secret())
        .update(body)
        .digest('hex')}`;
      const res = await deps.post(endpoint, body, {
        'content-type': 'application/json',
        'x-edusaas-signature': signature,
      });
      if (res.status >= 500 || res.status === 429)
        throw new Error(`Support endpoint answered ${res.status} for ${id}; Lambda will retry`);
      if (res.status >= 400) done('refused', { status: res.status });
      else done('posted');
    }
    return outcomes;
  };
}

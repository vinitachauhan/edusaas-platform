import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createInboundHandler, type InboundDeps, type SesEvent } from '../src/index';

const SECRET = 's'.repeat(32);
const ENDPOINT = 'https://control.example.test/v1/support-hooks/email';

const event = (id: string, receipt: Partial<SesEvent['Records'][0]['ses']['receipt']> = {}) => ({
  Records: [
    {
      ses: {
        mail: { messageId: id },
        receipt: { recipients: ['help@support.example.test'], ...receipt },
      },
    },
  ],
});

function setup(messages: Record<string, string>, status = 200) {
  const posts: Array<{ url: string; body: string; headers: Record<string, string> }> = [];
  const logs: Array<Record<string, unknown>> = [];
  const deps: InboundDeps = {
    readMessage: async (id) => Buffer.from(messages[id]!, 'utf8'),
    secret: async () => SECRET,
    post: async (url, body, headers) => {
      posts.push({ url, body, headers });
      return { status };
    },
    log: (e) => logs.push(e),
  };
  return { run: createInboundHandler(ENDPOINT, deps), posts, logs };
}

const message =
  'From: Asha <asha@example.test>\r\nSubject: Help\r\nMessage-ID: <m1@x>\r\n\r\nHello';

describe('inbound email handler', () => {
  it('posts the signed body the control plane expects', async () => {
    const { run, posts, logs } = setup({ ses1: message });
    expect(await run(event('ses1'))).toEqual(['posted']);
    const [p] = posts;
    expect(p!.url).toBe(ENDPOINT);
    expect(JSON.parse(p!.body)).toEqual({
      from: 'asha@example.test',
      fromName: 'Asha',
      to: ['help@support.example.test'],
      subject: 'Help',
      text: 'Hello',
      messageId: '<m1@x>',
    });
    const expected = createHmac('sha256', SECRET).update(p!.body).digest('hex');
    expect(p!.headers['x-edusaas-signature']).toBe(`sha256=${expected}`);
    // Logs carry the SES id and outcome, never an address or content.
    expect(JSON.stringify(logs)).not.toContain('asha');
  });

  it('drops spam, viruses and auto-replies without posting', async () => {
    const { run, posts } = setup({
      a: message,
      b: message,
      c: 'From: a@example.test\r\nAuto-Submitted: auto-replied\r\n\r\nAway',
    });
    expect(await run(event('a', { spamVerdict: { status: 'FAIL' } }))).toEqual(['spam']);
    expect(await run(event('b', { virusVerdict: { status: 'FAIL' } }))).toEqual(['virus']);
    expect(await run(event('c'))).toEqual(['automatic']);
    expect(posts).toHaveLength(0);
  });

  it('uses the SES id when the message has none', async () => {
    const { run, posts } = setup({ ses9: 'From: a@example.test\r\n\r\nHi' });
    await run(event('ses9'));
    expect(JSON.parse(posts[0]!.body).messageId).toBe('ses:ses9');
  });

  it('throws on 5xx and 429 so Lambda retries, and drops on 4xx', async () => {
    await expect(setup({ x: message }, 503).run(event('x'))).rejects.toThrow(/retry/);
    await expect(setup({ x: message }, 429).run(event('x'))).rejects.toThrow(/retry/);
    expect(await setup({ x: message }, 400).run(event('x'))).toEqual(['refused']);
  });
});

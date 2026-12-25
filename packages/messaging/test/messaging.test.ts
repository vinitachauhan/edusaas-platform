import { createDecipheriv, createECDH, createHmac, createPublicKey, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  b64url,
  CountryRoutedSms,
  encryptPayload,
  generateVapidKeys,
  LogProviders,
  MetaWhatsAppProvider,
  Msg91SmsProvider,
  ProviderError,
  TwilioSmsProvider,
  vapidAuthorization,
  WebPushSender,
} from '../src';

const hmac = (k: Buffer, d: Buffer) => createHmac('sha256', k).update(d).digest();
const hkdf = (salt: Buffer, ikm: Buffer, info: Buffer, n: number) =>
  hmac(hmac(salt, ikm), Buffer.concat([info, Buffer.from([1])])).subarray(0, n);

/** The browser's side of RFC 8291, to prove the server's encryption decrypts. */
function decrypt(body: Buffer, ua: ReturnType<typeof createECDH>, auth: Buffer): string {
  const salt = body.subarray(0, 16);
  const idlen = body.readUInt8(20);
  const asPublic = body.subarray(21, 21 + idlen);
  const ct = body.subarray(21 + idlen);
  const secret = ua.computeSecret(asPublic);
  const info = Buffer.concat([Buffer.from('WebPush: info\0'), ua.getPublicKey(), asPublic]);
  const ikm = hkdf(auth, secret, info, 32);
  const cek = hkdf(salt, ikm, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdf(salt, ikm, Buffer.from('Content-Encoding: nonce\0'), 12);
  const d = createDecipheriv('aes-128-gcm', cek, nonce);
  d.setAuthTag(ct.subarray(ct.length - 16));
  const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  expect(plain[plain.length - 1]).toBe(2); // last-record delimiter
  return plain.subarray(0, plain.length - 1).toString();
}

function browser() {
  const ua = createECDH('prime256v1');
  ua.generateKeys();
  const auth = Buffer.from('0123456789abcdef');
  return { ua, auth, sub: { p256dh: b64url.encode(ua.getPublicKey()), auth: b64url.encode(auth) } };
}

describe('web push', () => {
  it('encrypts a payload the subscribing browser can decrypt (RFC 8291)', () => {
    const { ua, auth, sub } = browser();
    const body = encryptPayload(sub, Buffer.from('{"title":"Notice"}'));
    expect(body.readUInt32BE(16)).toBe(4096);
    expect(decrypt(body, ua, auth)).toBe('{"title":"Notice"}');
  });

  it('refuses malformed keys and oversized payloads', () => {
    const { sub } = browser();
    expect(() => encryptPayload({ ...sub, auth: 'abc' }, Buffer.from('x'))).toThrow();
    expect(() => encryptPayload(sub, Buffer.alloc(4000))).toThrow(/too large/);
  });

  it('signs a VAPID JWT (ES256) for the endpoint origin', () => {
    const keys = generateVapidKeys('mailto:ops@example.test');
    const header = vapidAuthorization('https://push.example.test/abc', keys, 1_700_000_000_000);
    const m = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(header)!;
    expect(m[4]).toBe(keys.publicKey);
    const claims = JSON.parse(b64url.decode(m[2]!).toString()) as Record<string, unknown>;
    expect(claims).toMatchObject({
      aud: 'https://push.example.test',
      sub: 'mailto:ops@example.test',
      exp: 1_700_000_000 + 12 * 3600,
    });
    const pub = b64url.decode(keys.publicKey);
    const key = createPublicKey({
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: b64url.encode(pub.subarray(1, 33)),
        y: b64url.encode(pub.subarray(33)),
      },
      format: 'jwk',
    });
    const ok = verify(
      'sha256',
      Buffer.from(`${m[1]}.${m[2]}`),
      { key, dsaEncoding: 'ieee-p1363' },
      b64url.decode(m[3]!),
    );
    expect(ok).toBe(true);
  });

  it('reports expired subscriptions as gone', async () => {
    const { sub } = browser();
    const calls: RequestInit[] = [];
    const sender = new WebPushSender(generateVapidKeys('mailto:a@b.test'), (async (
      _url: string,
      init: RequestInit,
    ) => {
      calls.push(init);
      return new Response(null, { status: 410 });
    }) as unknown as typeof fetch);
    expect(await sender.send({ endpoint: 'https://push.test/x', ...sub }, { title: 't' })).toBe(
      'gone',
    );
    expect((calls[0]!.headers as Record<string, string>)['content-encoding']).toBe('aes128gcm');
  });
});

describe('providers', () => {
  const recorder = () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const f = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;
    return { calls, f };
  };

  it('MSG91 sends the DLT template, entity and header and needs a template id', async () => {
    const { calls, f } = recorder();
    const p = new Msg91SmsProvider({ authKey: 'k', defaultSender: 'EDUSAS' }, f);
    await p.sendSms({
      to: '+919812345678',
      text: 'Hello',
      dlt: { templateId: '1107000000000001', entityId: '1201000000000001' },
    });
    const q = new URL(calls[0]!.url).searchParams;
    expect(q.get('mobiles')).toBe('919812345678');
    expect(q.get('DLT_TE_ID')).toBe('1107000000000001');
    expect(q.get('PE_ID')).toBe('1201000000000001');
    expect(q.get('sender')).toBe('EDUSAS');
    await expect(p.sendSms({ to: '+919812345678', text: 'x' })).rejects.toMatchObject({
      permanent: true,
    });
  });

  it('Twilio posts a form with basic auth', async () => {
    const { calls, f } = recorder();
    await new TwilioSmsProvider(
      { accountSid: 'AC1', authToken: 't', from: '+15550001111' },
      f,
    ).sendSms({ to: '+15551234567', text: 'Hi' });
    expect(calls[0]!.url).toContain('/Accounts/AC1/Messages.json');
    expect(String(calls[0]!.init!.body)).toContain('To=%2B15551234567');
  });

  it('WhatsApp sends an approved template with ordered parameters', async () => {
    const { calls, f } = recorder();
    await new MetaWhatsAppProvider({ accessToken: 'tok', phoneNumberId: '123' }, f).sendWhatsApp({
      to: '+919812345678',
      template: { name: 'fee_reminder', language: 'en' },
      params: ['Aarav', 'INR 3,500.00'],
    });
    const body = JSON.parse(String(calls[0]!.init!.body)) as {
      template: { components: { parameters: { text: string }[] }[] };
    };
    expect(body.template.components[0]!.parameters.map((x) => x.text)).toEqual([
      'Aarav',
      'INR 3,500.00',
    ]);
  });

  it('routes Indian numbers to the DLT provider and others elsewhere', async () => {
    const india = new LogProviders();
    const rest = new LogProviders();
    const r = new CountryRoutedSms(india, rest);
    await r.sendSms({ to: '+919812345678', text: 'a' });
    await r.sendSms({ to: '+15551234567', text: 'b' });
    expect(india.sms).toHaveLength(1);
    expect(rest.sms).toHaveLength(1);
    await expect(
      new CountryRoutedSms(null, rest).sendSms({ to: '+91999', text: 'c' }),
    ).rejects.toBeInstanceOf(ProviderError);
  });

  it('treats 4xx as permanent and 5xx as worth retrying', async () => {
    const fail = (status: number) =>
      (async () => new Response('no', { status })) as unknown as typeof fetch;
    const t = (s: number) =>
      new TwilioSmsProvider({ accountSid: 'A', authToken: 't', from: '+1' }, fail(s)).sendSms({
        to: '+1555',
        text: 'x',
      });
    await expect(t(400)).rejects.toMatchObject({ permanent: true });
    await expect(t(503)).rejects.toMatchObject({ permanent: false });
  });
});

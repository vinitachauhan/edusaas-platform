import {
  createCipheriv,
  createECDH,
  createHmac,
  createPrivateKey,
  randomBytes,
  sign,
} from 'node:crypto';

/**
 * Web Push without a third-party library (ADR 0011 §6): the payload is encrypted
 * per RFC 8291 (aes128gcm, RFC 8188) and the request is signed with a VAPID JWT
 * (RFC 8292, ES256). Everything uses Node's crypto.
 */

export interface PushSubscriptionKeys {
  endpoint: string;
  /** The browser's P-256 public key, base64url (65 bytes uncompressed). */
  p256dh: string;
  /** The browser's auth secret, base64url (16 bytes). */
  auth: string;
}

export interface VapidKeys {
  /** base64url, 65-byte uncompressed P-256 point: what the browser subscribes with. */
  publicKey: string;
  /** base64url, 32-byte private scalar. */
  privateKey: string;
  /** mailto: or https: contact for push services. */
  subject: string;
}

export const b64url = {
  encode: (b: Buffer | Uint8Array) => Buffer.from(b).toString('base64url'),
  decode: (s: string) => Buffer.from(s, 'base64url'),
};

/** A new VAPID key pair (development, or to configure a region once). */
export function generateVapidKeys(subject: string): VapidKeys {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    publicKey: b64url.encode(ecdh.getPublicKey()),
    privateKey: b64url.encode(ecdh.getPrivateKey()),
    subject,
  };
}

const hmac = (key: Buffer, data: Buffer) => createHmac('sha256', key).update(data).digest();

/** HKDF (RFC 5869) with one output block, enough for every length used here. */
function hkdf(salt: Buffer, ikm: Buffer, info: Buffer, length: number): Buffer {
  const prk = hmac(salt, ikm);
  return hmac(prk, Buffer.concat([info, Buffer.from([1])])).subarray(0, length);
}

/** Encrypts a payload for one subscription: the aes128gcm body to POST. */
export function encryptPayload(
  sub: Pick<PushSubscriptionKeys, 'p256dh' | 'auth'>,
  payload: Buffer,
  opts: { salt?: Buffer; serverKeys?: ReturnType<typeof createECDH> } = {},
): Buffer {
  const uaPublic = b64url.decode(sub.p256dh);
  const authSecret = b64url.decode(sub.auth);
  if (uaPublic.length !== 65 || uaPublic[0] !== 4) throw new Error('Invalid p256dh key');
  if (authSecret.length !== 16) throw new Error('Invalid auth secret');
  if (payload.length > 3993) throw new Error('Push payload too large');

  const server = opts.serverKeys ?? createECDH('prime256v1');
  if (!opts.serverKeys) server.generateKeys();
  const asPublic = server.getPublicKey();
  const ecdhSecret = server.computeSecret(uaPublic);

  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = hkdf(authSecret, ecdhSecret, keyInfo, 32);
  const salt = opts.salt ?? randomBytes(16);
  const cek = hkdf(salt, ikm, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdf(salt, ikm, Buffer.from('Content-Encoding: nonce\0'), 12);

  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  // One record: the payload, then the 0x02 "last record" delimiter, no padding.
  const body = Buffer.concat([
    cipher.update(Buffer.concat([payload, Buffer.from([2])])),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  const header = Buffer.alloc(16 + 4 + 1);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header.writeUInt8(asPublic.length, 20);
  return Buffer.concat([header, asPublic, body]);
}

/** The VAPID Authorization header value for an endpoint's origin. */
export function vapidAuthorization(endpoint: string, keys: VapidKeys, now = Date.now()): string {
  const aud = new URL(endpoint).origin;
  const header = b64url.encode(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64url.encode(
    Buffer.from(
      JSON.stringify({ aud, exp: Math.floor(now / 1000) + 12 * 3600, sub: keys.subject }),
    ),
  );
  const pub = b64url.decode(keys.publicKey);
  const key = createPrivateKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      d: keys.privateKey,
      x: b64url.encode(pub.subarray(1, 33)),
      y: b64url.encode(pub.subarray(33, 65)),
    },
    format: 'jwk',
  });
  const signature = sign('sha256', Buffer.from(`${header}.${claims}`), {
    key,
    dsaEncoding: 'ieee-p1363',
  });
  return `vapid t=${header}.${claims}.${b64url.encode(signature)}, k=${keys.publicKey}`;
}

export type PushResult = 'sent' | 'gone' | 'failed';

export interface PushSender {
  send(
    sub: PushSubscriptionKeys,
    payload: Record<string, unknown>,
    opts?: { ttlSeconds?: number; urgency?: 'normal' | 'high' },
  ): Promise<PushResult>;
}

/** Sends through the subscription's push service. 404/410 mean the subscription is gone. */
export class WebPushSender implements PushSender {
  constructor(
    private readonly keys: VapidKeys,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async send(
    sub: PushSubscriptionKeys,
    payload: Record<string, unknown>,
    opts: { ttlSeconds?: number; urgency?: 'normal' | 'high' } = {},
  ): Promise<PushResult> {
    const body = encryptPayload(sub, Buffer.from(JSON.stringify(payload)));
    const res = await this.fetchImpl(sub.endpoint, {
      method: 'POST',
      headers: {
        'content-encoding': 'aes128gcm',
        'content-type': 'application/octet-stream',
        ttl: String(opts.ttlSeconds ?? 24 * 3600),
        urgency: opts.urgency ?? 'normal',
        authorization: vapidAuthorization(sub.endpoint, this.keys),
      },
      body: new Uint8Array(body),
    });
    if (res.status === 404 || res.status === 410) return 'gone';
    return res.ok ? 'sent' : 'failed';
  }
}

/** Local and tests: keeps what would have been pushed. */
export class LogPushSender implements PushSender {
  readonly sent: { endpoint: string; payload: Record<string, unknown> }[] = [];
  /** Endpoints that answer as if the subscription had expired. */
  readonly gone = new Set<string>();

  async send(sub: PushSubscriptionKeys, payload: Record<string, unknown>): Promise<PushResult> {
    if (this.gone.has(sub.endpoint)) return 'gone';
    this.sent.push({ endpoint: sub.endpoint, payload });
    if (this.sent.length > 500) this.sent.shift();
    return 'sent';
  }
}

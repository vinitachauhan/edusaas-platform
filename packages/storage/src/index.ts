import { createHmac, timingSafeEqual } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  S3Client,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

/**
 * Object storage for a region (ADR 0006 §11): data exports and ticket attachments.
 * Each region has its own bucket, so files stay in the tenant's region (D5).
 */
export interface ObjectStorage {
  readonly driver: 'local' | 's3';
  put(
    key: string,
    body: Readable | Buffer,
    opts: { contentType: string },
  ): Promise<{ size: number }>;
  get(key: string): Promise<Readable>;
  size(key: string): Promise<number | null>;
  delete(key: string): Promise<void>;
  /** Removes every object under a prefix (tenant deletion). Returns how many were removed. */
  deletePrefix(prefix: string): Promise<number>;
  /** A URL that downloads the object for a short time, with the given file name. */
  signedUrl(key: string, opts: { expiresInSeconds: number; filename: string }): Promise<string>;
}

export class StorageNotFound extends Error {}

const KEY = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;

/** Keys are plain relative paths: no "..", no leading slash, no odd characters. */
export function assertKey(key: string): string {
  if (key.length > 512 || !KEY.test(key) || key.split('/').some((p) => p === '..' || p === '.'))
    throw new Error(`Invalid storage key "${key}"`);
  return key;
}

const safeFilename = (name: string) =>
  name.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 120) || 'download';

// ------------------------------------------------------------------ local folder

export interface LocalStorageOptions {
  /** Folder that holds the objects. */
  root: string;
  /** Public base URL of the regional API that serves `/v1/files/...`. */
  publicUrl: string;
  /** At least 32 characters; signs download URLs. */
  signingSecret: string;
}

/** Signature over key, expiry and file name, so none of them can be changed. */
function sign(secret: string, key: string, exp: number, filename: string): string {
  return createHmac('sha256', secret).update(`${key}\n${exp}\n${filename}`).digest('base64url');
}

/** Development and tests only: refused in staging and production by the caller's env checks. */
export class LocalStorage implements ObjectStorage {
  readonly driver = 'local' as const;
  constructor(private readonly opts: LocalStorageOptions) {
    if (opts.signingSecret.length < 32)
      throw new Error('signingSecret must be at least 32 characters');
  }

  private file(key: string) {
    return path.join(this.opts.root, ...assertKey(key).split('/'));
  }

  async put(key: string, body: Readable | Buffer, _opts: { contentType: string }) {
    const file = this.file(key);
    await mkdir(path.dirname(file), { recursive: true });
    let size = 0;
    const count = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        size += chunk.length;
        cb(null, chunk);
      },
    });
    await pipeline(
      Buffer.isBuffer(body) ? Readable.from([body]) : body,
      count,
      createWriteStream(file),
    );
    return { size };
  }

  async get(key: string): Promise<Readable> {
    if ((await this.size(key)) === null) throw new StorageNotFound(key);
    return createReadStream(this.file(key));
  }

  async size(key: string): Promise<number | null> {
    try {
      return (await stat(this.file(key))).size;
    } catch {
      return null;
    }
  }

  async delete(key: string) {
    await rm(this.file(key), { force: true });
  }

  async deletePrefix(prefix: string) {
    const dir = this.file(prefix.replace(/\/+$/, ''));
    let n = 0;
    const count = async (d: string): Promise<void> => {
      for (const e of await readdir(d, { withFileTypes: true }).catch(() => [])) {
        if (e.isDirectory()) await count(path.join(d, e.name));
        else n++;
      }
    };
    await count(dir);
    await rm(dir, { recursive: true, force: true });
    return n;
  }

  async signedUrl(key: string, opts: { expiresInSeconds: number; filename: string }) {
    const exp = Math.floor(Date.now() / 1000) + opts.expiresInSeconds;
    const filename = safeFilename(opts.filename);
    const url = new URL(`/v1/files/${assertKey(key)}`, this.opts.publicUrl);
    url.searchParams.set('exp', String(exp));
    url.searchParams.set('name', filename);
    url.searchParams.set('sig', sign(this.opts.signingSecret, key, exp, filename));
    return url.toString();
  }

  /** Checks a download URL's parameters; returns the file name to serve, or null. */
  verify(
    key: string,
    q: { exp?: string; name?: string; sig?: string },
    now = Date.now(),
  ): string | null {
    try {
      assertKey(key);
    } catch {
      return null;
    }
    const exp = Number(q.exp);
    if (!Number.isInteger(exp) || exp * 1000 < now || !q.name || !q.sig) return null;
    const expected = Buffer.from(sign(this.opts.signingSecret, key, exp, q.name));
    const given = Buffer.from(q.sig);
    return expected.length === given.length && timingSafeEqual(expected, given) ? q.name : null;
  }
}

// ------------------------------------------------------------------ S3

export interface S3StorageOptions {
  bucket: string;
  region: string;
  /** For S3-compatible stores (MinIO locally); omit on AWS. */
  endpoint?: string;
  forcePathStyle?: boolean;
  /** KMS key for server-side encryption; omit for SSE-S3. */
  kmsKeyId?: string;
}

export class S3Storage implements ObjectStorage {
  readonly driver = 's3' as const;
  private readonly s3: S3Client;
  constructor(private readonly opts: S3StorageOptions) {
    this.s3 = new S3Client({
      region: opts.region,
      endpoint: opts.endpoint,
      forcePathStyle: opts.forcePathStyle,
    });
  }

  async put(key: string, body: Readable | Buffer, opts: { contentType: string }) {
    let size = 0;
    const count = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        size += chunk.length;
        cb(null, chunk);
      },
    });
    const source = Buffer.isBuffer(body) ? Readable.from([body]) : body;
    source.pipe(count);
    await new Upload({
      client: this.s3,
      params: {
        Bucket: this.opts.bucket,
        Key: assertKey(key),
        Body: count,
        ContentType: opts.contentType,
        ...(this.opts.kmsKeyId
          ? { ServerSideEncryption: 'aws:kms', SSEKMSKeyId: this.opts.kmsKeyId }
          : { ServerSideEncryption: 'AES256' }),
      },
    }).done();
    return { size };
  }

  async get(key: string): Promise<Readable> {
    try {
      const r = await this.s3.send(
        new GetObjectCommand({ Bucket: this.opts.bucket, Key: assertKey(key) }),
      );
      return r.Body as Readable;
    } catch (e) {
      if ((e as { name?: string }).name === 'NoSuchKey') throw new StorageNotFound(key);
      throw e;
    }
  }

  async size(key: string) {
    try {
      const r = await this.s3.send(
        new HeadObjectCommand({ Bucket: this.opts.bucket, Key: assertKey(key) }),
      );
      return r.ContentLength ?? 0;
    } catch {
      return null;
    }
  }

  async delete(key: string) {
    await this.s3.send(new DeleteObjectCommand({ Bucket: this.opts.bucket, Key: assertKey(key) }));
  }

  async deletePrefix(prefix: string) {
    const p = `${assertKey(prefix.replace(/\/+$/, ''))}/`;
    let n = 0;
    let token: string | undefined;
    do {
      const page = await this.s3.send(
        new ListObjectsV2Command({ Bucket: this.opts.bucket, Prefix: p, ContinuationToken: token }),
      );
      const keys = (page.Contents ?? []).map((o) => ({ Key: o.Key! }));
      if (keys.length) {
        await this.s3.send(
          new DeleteObjectsCommand({
            Bucket: this.opts.bucket,
            Delete: { Objects: keys, Quiet: true },
          }),
        );
        n += keys.length;
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    return n;
  }

  signedUrl(key: string, opts: { expiresInSeconds: number; filename: string }) {
    return getSignedUrl(
      this.s3,
      new GetObjectCommand({
        Bucket: this.opts.bucket,
        Key: assertKey(key),
        ResponseContentDisposition: `attachment; filename="${safeFilename(opts.filename)}"`,
      }),
      { expiresIn: opts.expiresInSeconds },
    );
  }
}

// ------------------------------------------------------------------ factory

export interface StorageEnv {
  APP_ENV: string;
  STORAGE_DRIVER: 'local' | 's3';
  STORAGE_LOCAL_DIR?: string;
  STORAGE_PUBLIC_URL?: string;
  STORAGE_SIGNING_SECRET?: string;
  STORAGE_BUCKET?: string;
  STORAGE_REGION?: string;
  STORAGE_ENDPOINT?: string;
  STORAGE_KMS_KEY_ID?: string;
}

export function createStorage(env: StorageEnv): ObjectStorage {
  if (env.STORAGE_DRIVER === 's3') {
    if (!env.STORAGE_BUCKET || !env.STORAGE_REGION)
      throw new Error('STORAGE_BUCKET and STORAGE_REGION are required for STORAGE_DRIVER=s3');
    return new S3Storage({
      bucket: env.STORAGE_BUCKET,
      region: env.STORAGE_REGION,
      endpoint: env.STORAGE_ENDPOINT,
      forcePathStyle: !!env.STORAGE_ENDPOINT,
      kmsKeyId: env.STORAGE_KMS_KEY_ID,
    });
  }
  if (env.APP_ENV === 'staging' || env.APP_ENV === 'production')
    throw new Error('STORAGE_DRIVER=local is not allowed in staging or production');
  if (!env.STORAGE_LOCAL_DIR || !env.STORAGE_PUBLIC_URL || !env.STORAGE_SIGNING_SECRET)
    throw new Error(
      'STORAGE_LOCAL_DIR, STORAGE_PUBLIC_URL and STORAGE_SIGNING_SECRET are required for local storage',
    );
  return new LocalStorage({
    root: env.STORAGE_LOCAL_DIR,
    publicUrl: env.STORAGE_PUBLIC_URL,
    signingSecret: env.STORAGE_SIGNING_SECRET,
  });
}

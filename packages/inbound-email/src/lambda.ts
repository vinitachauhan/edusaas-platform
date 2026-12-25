/**
 * The Lambda entry point (bundled to dist/lambda/handler.mjs). The AWS SDK comes from
 * the Node.js Lambda runtime, so it is not bundled. Environment, set by Terraform
 * (infra/terraform/modules/inbound-email):
 *   INBOUND_BUCKET, INBOUND_PREFIX  where SES stores raw messages
 *   INBOUND_ENDPOINT               https://<control plane>/v1/support-hooks/email
 *   INBOUND_SECRET_ARN             Secrets Manager ARN of SUPPORT_INBOUND_SECRET
 */
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { createInboundHandler, type SesEvent } from './inbound';

const need = (name: string) => {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
};

const s3 = new S3Client({});
const secretArn = need('INBOUND_SECRET_ARN');
// The secret may live in another region than the function: use the ARN's own.
const secrets = new SecretsManagerClient({ region: secretArn.split(':')[3] });
let cachedSecret: Promise<string> | null = null;

const run = createInboundHandler(need('INBOUND_ENDPOINT'), {
  async readMessage(id) {
    const out = await s3.send(
      new GetObjectCommand({
        Bucket: need('INBOUND_BUCKET'),
        Key: `${process.env.INBOUND_PREFIX ?? ''}${id}`,
      }),
    );
    return Buffer.from(await out.Body!.transformToByteArray());
  },
  secret() {
    cachedSecret ??= secrets
      .send(new GetSecretValueCommand({ SecretId: secretArn }))
      .then((r) => {
        if (!r.SecretString) throw new Error('SUPPORT_INBOUND_SECRET is empty');
        return r.SecretString;
      })
      .catch((e: unknown) => {
        cachedSecret = null;
        throw e;
      });
    return cachedSecret;
  },
  async post(url, body, headers) {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.timeout(15_000),
    });
    return { status: res.status };
  },
  log(entry) {
    console.log(JSON.stringify(entry));
  },
});

export const handler = async (event: SesEvent) => {
  await run(event);
};

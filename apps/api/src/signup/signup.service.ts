import { Inject, Injectable, Logger } from '@nestjs/common';
import { generateOtp, hashToken, type Identifier } from '@edusaas/identity';
import type { OrgType } from '@edusaas/permissions';
import { AppError, tooManyRequests } from '../common/errors';
import { API_ENV, type ApiEnv } from '../env';
import { CONTROL_PLANE, type ControlPlaneClient } from '../infra/control-plane.client';
import { AUTH_DB, type RegionDb } from '../infra/database';
import { MESSAGE_SENDER, type MessageSender } from '../infra/message-sender';
import { RATE_LIMITER, type RateLimiter } from '../infra/rate-limiter';
import { ProvisioningService } from '../provisioning/provisioning.service';

const CODE_TTL_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 5;

/** Names a school cannot take: they would shadow our own hosts. */
export const RESERVED_SUBDOMAINS = new Set([
  'www',
  'app',
  'api',
  'admin',
  'auth',
  'login',
  'signup',
  'billing',
  'help',
  'support',
  'status',
  'docs',
  'mail',
  'static',
  'cdn',
  'assets',
  'edge',
  'control',
  'console',
  'in',
  'us',
  'test',
  'demo',
]);

const COUNTRY_REGION: Record<string, 'in' | 'us'> = { IN: 'in', US: 'us' };
const COUNTRY_CURRENCY: Record<string, string> = { IN: 'INR', US: 'USD' };

export interface CompleteSignupInput {
  signupId: string;
  code: string;
  country: string;
  organisation: { name: string; subdomain: string; orgType: OrgType; timezone: string };
  owner: { displayName: string };
  ip?: string | null;
}

const invalidCode = () =>
  new AppError(400, 'invalid_code', 'That code is not correct or has expired');

/**
 * Self-serve signup (Flow 1), called by the auth edge: prove the email or phone
 * with a one-time code, then provision the organisation with that person as Org
 * Owner and start the trial in the control plane.
 */
@Injectable()
export class SignupService {
  private readonly logger = new Logger('Signup');

  constructor(
    @Inject(API_ENV) private readonly env: ApiEnv,
    @Inject(AUTH_DB) private readonly authDb: RegionDb,
    @Inject(RATE_LIMITER) private readonly limiter: RateLimiter,
    @Inject(MESSAGE_SENDER) private readonly sender: MessageSender,
    @Inject(CONTROL_PLANE) private readonly controlPlane: ControlPlaneClient,
    private readonly provisioning: ProvisioningService,
  ) {}

  private async limit(key: string, max: number, windowSeconds: number) {
    const r = await this.limiter.hit(key, max, windowSeconds);
    if (!r.allowed) throw tooManyRequests(r.retryAfterSeconds);
  }

  assertCountry(country: string) {
    if (COUNTRY_REGION[country] !== this.env.REGION)
      throw new AppError(
        400,
        'wrong_region',
        'Organisations in that country are created in another region',
      );
  }

  async start(
    identifier: Identifier,
    country: string,
    ip?: string | null,
  ): Promise<{ signupId: string }> {
    this.assertCountry(country);
    await this.limit(`signup:id:${identifier.value}`, 5, 15 * 60);
    if (ip) await this.limit(`signup:ip:${ip}`, 20, 15 * 60);
    const code = generateOtp();
    const c = await this.authDb
      .insertInto('identity.signup_challenge')
      .values({
        identifier_kind: identifier.kind,
        identifier_value: identifier.value,
        code_hash: 'pending',
        expires_at: new Date(Date.now() + CODE_TTL_MS),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    // Bound to the challenge, so a code hash is useless anywhere else.
    await this.authDb
      .updateTable('identity.signup_challenge')
      .set({ code_hash: hashToken(`${c.id}:${code}`) })
      .where('id', '=', c.id)
      .execute();
    await this.sender.send({
      channel: identifier.kind === 'email' ? 'email' : 'sms',
      to: identifier.value,
      template: 'signup_otp',
      params: { code },
    });
    return { signupId: c.id };
  }

  async complete(
    input: CompleteSignupInput,
  ): Promise<{ tenantId: string; personId: string; subdomain: string }> {
    this.assertCountry(input.country);
    const subdomain = input.organisation.subdomain.toLowerCase();
    if (RESERVED_SUBDOMAINS.has(subdomain))
      throw new AppError(409, 'subdomain_taken', 'That web address is not available');
    if (input.ip) await this.limit(`signup:complete:ip:${input.ip}`, 30, 15 * 60);

    const identifier = await this.authDb.transaction().execute(async (trx) => {
      const c = await trx
        .selectFrom('identity.signup_challenge')
        .selectAll()
        .where('id', '=', input.signupId)
        .forUpdate()
        .executeTakeFirst();
      if (!c || c.consumed_at || c.expires_at.getTime() < Date.now() || c.attempts >= MAX_ATTEMPTS)
        return null;
      if (c.code_hash !== hashToken(`${c.id}:${input.code}`)) {
        await trx
          .updateTable('identity.signup_challenge')
          .set({ attempts: c.attempts + 1 })
          .where('id', '=', c.id)
          .execute();
        return null;
      }
      await trx
        .updateTable('identity.signup_challenge')
        .set({ consumed_at: new Date() })
        .where('id', '=', c.id)
        .execute();
      return { kind: c.identifier_kind, value: c.identifier_value } as Identifier;
    });
    if (!identifier) throw invalidCode();

    let provisioned;
    try {
      provisioned = await this.provisioning.provision({
        name: input.organisation.name,
        subdomain,
        orgType: input.organisation.orgType,
        country: input.country,
        timezone: input.organisation.timezone,
        currency: COUNTRY_CURRENCY[input.country] ?? 'USD',
        owner: { identifier: identifier.value, displayName: input.owner.displayName },
      });
    } catch (e) {
      // A taken web address should not cost the person their code: let them try another.
      await this.authDb
        .updateTable('identity.signup_challenge')
        .set({ consumed_at: null })
        .where('id', '=', input.signupId)
        .execute();
      throw e;
    }

    try {
      await this.controlPlane.startSubscription(provisioned.tenantId, {
        region: this.env.REGION as 'in' | 'us',
        country: input.country,
        legalName: input.organisation.name,
        contact:
          identifier.kind === 'email' ? { email: identifier.value } : { phone: identifier.value },
      });
    } catch (e) {
      // The tenant starts as 'trialing' here; the control plane's nightly reconcile creates the missing trial.
      this.logger.error(
        `Trial start for ${provisioned.tenantId} failed; reconcile will retry: ${(e as Error).message}`,
      );
    }

    const user = await this.authDb
      .selectFrom('identity.user_account')
      .select('person_id')
      .where('id', '=', provisioned.ownerUserId)
      .executeTakeFirstOrThrow();
    return { tenantId: provisioned.tenantId, personId: user.person_id, subdomain };
  }
}

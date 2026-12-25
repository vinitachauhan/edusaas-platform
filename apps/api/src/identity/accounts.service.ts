import { Inject, Injectable } from '@nestjs/common';
import {
  identifierHmac,
  InvalidIdentifierError,
  normalizeIdentifier,
  type Identifier,
} from '@edusaas/identity';
import { badRequest, conflict } from '../common/errors';
import { API_ENV, type ApiEnv } from '../env';
import { DIRECTORY, type DirectoryClient } from '../infra/directory.client';
import { AUTH_DB, type RegionDb } from '../infra/database';
import { TenantPools } from '../tenancy/tenant-pools.service';

/** Country → calling code, for phone numbers typed without one. Extend per market. */
const CALLING_CODES: Record<string, string> = { IN: '91', US: '1' };

export interface EnsuredAccount {
  userId: string;
  personId: string;
  identifier: Identifier;
  created: boolean;
}

@Injectable()
export class AccountsService {
  constructor(
    @Inject(API_ENV) private readonly env: ApiEnv,
    @Inject(AUTH_DB) private readonly authDb: RegionDb,
    @Inject(TenantPools) private readonly pools: TenantPools,
    @Inject(DIRECTORY) private readonly directory: DirectoryClient,
  ) {}

  parseIdentifier(raw: string, tenantCountry?: string): Identifier {
    try {
      return normalizeIdentifier(raw, tenantCountry ? CALLING_CODES[tenantCountry] : undefined);
    } catch (e) {
      if (e instanceof InvalidIdentifierError) throw badRequest('invalid_identifier', e.message);
      throw e;
    }
  }

  hmac(id: Identifier): string {
    return identifierHmac(this.env.IDENTIFIER_PEPPER, id);
  }

  /**
   * Finds or creates the person in the global directory, then this region's
   * account for them. Credentials are never set here: new people sign in with an
   * OTP and may then set a password in their home region.
   */
  async ensureAccount(identifier: Identifier, displayName: string): Promise<EnsuredAccount> {
    const person = await this.directory.resolvePerson(
      [{ kind: identifier.kind, hmac: this.hmac(identifier) }],
      this.env.REGION,
    );
    const existing = await this.authDb
      .selectFrom('identity.user_account')
      .select(['id', 'email', 'phone'])
      .where('person_id', '=', person.personId)
      .executeTakeFirst();

    if (existing) {
      const column = identifier.kind === 'email' ? 'email' : 'phone';
      if (!existing[column]) {
        await this.authDb
          .updateTable('identity.user_account')
          .set({ [column]: identifier.value, updated_at: new Date() })
          .where('id', '=', existing.id)
          .execute();
        await this.pools.refreshProfile(existing.id);
      }
      return { userId: existing.id, personId: person.personId, identifier, created: false };
    }

    try {
      const row = await this.authDb
        .insertInto('identity.user_account')
        .values({
          person_id: person.personId,
          display_name: displayName,
          email: identifier.kind === 'email' ? identifier.value : null,
          phone: identifier.kind === 'phone' ? identifier.value : null,
          is_home_region: person.homeRegion === this.env.REGION,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      return { userId: row.id, personId: person.personId, identifier, created: true };
    } catch (e) {
      if ((e as { code?: string }).code === '23505')
        throw conflict(
          'identifier_in_use',
          'This email or phone is already used by another account',
        );
      throw e;
    }
  }
}

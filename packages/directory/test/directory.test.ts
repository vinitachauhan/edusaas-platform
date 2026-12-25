import { createHash } from 'node:crypto';
import { createTestDatabase, type TestDatabase } from '@edusaas/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '@edusaas/db';
import {
  createEdgeSession,
  findPersonByIdentifier,
  findTenantBySubdomain,
  IdentifierConflictError,
  releaseTenant,
  reserveTenant,
  resolveOrCreatePerson,
  revokeEdgeSession,
  setTenantStatus,
  SubdomainTakenError,
  useEdgeSession,
} from '../src/index';

const h = (s: string) => createHash('sha256').update(s).digest('hex');

describe('control-plane directory', () => {
  let db: TestDatabase;
  beforeAll(async () => {
    db = await createTestDatabase({
      label: 'global',
      prepare: async (owner) => {
        const r = await migrate(owner, 'global', 'latest');
        if (r.error) throw r.error;
      },
    });
  });
  afterAll(async () => db?.destroy());

  it('creates a person once and links regions and identifiers', async () => {
    const first = await resolveOrCreatePerson(
      db.owner,
      [{ kind: 'phone', hmac: h('phone:+919800000001') }],
      'in',
    );
    expect(first).toMatchObject({ created: true, homeRegion: 'in', regions: ['in'] });

    // Same person invited later in the US by phone and email: same person, home stays India.
    const again = await resolveOrCreatePerson(
      db.owner,
      [
        { kind: 'phone', hmac: h('phone:+919800000001') },
        { kind: 'email', hmac: h('email:parent@example.com') },
      ],
      'us',
    );
    expect(again).toMatchObject({
      created: false,
      personId: first.personId,
      homeRegion: 'in',
      regions: ['in', 'us'],
    });
    expect((await findPersonByIdentifier(db.owner, h('email:parent@example.com')))?.personId).toBe(
      first.personId,
    );
  });

  it('refuses identifiers that belong to two different people', async () => {
    await resolveOrCreatePerson(
      db.owner,
      [{ kind: 'email', hmac: h('email:x@example.com') }],
      'in',
    );
    await resolveOrCreatePerson(
      db.owner,
      [{ kind: 'email', hmac: h('email:y@example.com') }],
      'in',
    );
    await expect(
      resolveOrCreatePerson(
        db.owner,
        [
          { kind: 'email', hmac: h('email:x@example.com') },
          { kind: 'email', hmac: h('email:y@example.com') },
        ],
        'us',
      ),
    ).rejects.toBeInstanceOf(IdentifierConflictError);
  });

  it('reserves subdomains globally and releases failed provisioning', async () => {
    const t1 = crypto.randomUUID();
    await reserveTenant(db.owner, {
      tenantId: t1,
      region: 'in',
      subdomain: 'dps-noida',
      orgType: 'school',
    });
    await expect(
      reserveTenant(db.owner, {
        tenantId: crypto.randomUUID(),
        region: 'us',
        subdomain: 'dps-noida',
        orgType: 'school',
      }),
    ).rejects.toBeInstanceOf(SubdomainTakenError);
    await releaseTenant(db.owner, t1);
    expect(await findTenantBySubdomain(db.owner, 'dps-noida')).toBeNull();

    const t2 = crypto.randomUUID();
    await reserveTenant(db.owner, {
      tenantId: t2,
      region: 'us',
      subdomain: 'dps-noida',
      orgType: 'school',
    });
    await setTenantStatus(db.owner, t2, 'active');
    await releaseTenant(db.owner, t2); // active tenants are not released
    expect(await findTenantBySubdomain(db.owner, 'DPS-Noida')).toMatchObject({
      tenantId: t2,
      region: 'us',
      status: 'active',
    });
  });

  it('edge sessions expire and revoke', async () => {
    const p = await resolveOrCreatePerson(
      db.owner,
      [{ kind: 'email', hmac: h('email:s@example.com') }],
      'us',
    );
    await createEdgeSession(db.owner, {
      personId: p.personId,
      tokenHash: h('tok1'),
      amr: ['otp'],
      ttlSeconds: 3600,
    });
    expect(await useEdgeSession(db.owner, h('tok1'))).toMatchObject({
      personId: p.personId,
      amr: ['otp'],
    });
    await revokeEdgeSession(db.owner, h('tok1'));
    expect(await useEdgeSession(db.owner, h('tok1'))).toBeNull();

    await createEdgeSession(db.owner, {
      personId: p.personId,
      tokenHash: h('tok2'),
      amr: ['otp'],
      ttlSeconds: -1,
    });
    expect(await useEdgeSession(db.owner, h('tok2'))).toBeNull();
  });
});

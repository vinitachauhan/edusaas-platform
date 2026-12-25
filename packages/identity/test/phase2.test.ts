import { describe, expect, it } from 'vitest';
import {
  AssertionSigner,
  AssertionVerifier,
  currentTotp,
  extractEmail,
  generateAssertionKeyPair,
  generateRecoveryCodes,
  hashRecoveryCode,
  ImpersonationSigner,
  ImpersonationVerifier,
  isRecoveryCodeShape,
  newTotpSecret,
  normalizeRecoveryCode,
  SsoRegistry,
  ssoConfigsFrom,
  verifyTotp,
} from '../src/index';

describe('recovery codes', () => {
  it('generates ten distinct, well-formed codes and only their hashes are kept', () => {
    const { codes, hashes } = generateRecoveryCodes();
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    for (const c of codes) {
      expect(c).toMatch(/^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/);
      expect(isRecoveryCodeShape(c)).toBe(true);
    }
    expect(hashes[0]).toBe(hashRecoveryCode(codes[0]!));
    expect(hashes[0]).not.toContain(codes[0]!.slice(0, 5));
  });

  it('accepts codes typed loosely: lower case, spaces, O for 0, I or L for 1', () => {
    expect(normalizeRecoveryCode('ab0c1-de f11')).toBe('AB0C1DEF11');
    expect(hashRecoveryCode('abOcI-defLl')).toBe(hashRecoveryCode('AB0C1-DEF11'));
    expect(isRecoveryCodeShape('123456')).toBe(false);
  });
});

describe('TOTP', () => {
  it('accepts the current code once', () => {
    const s = newTotpSecret();
    const step = verifyTotp(s, currentTotp(s), null);
    expect(step).not.toBeNull();
    expect(verifyTotp(s, currentTotp(s), step)).toBeNull();
  });
});

describe('SSO email extraction', () => {
  it('needs a verified email from Google', () => {
    expect(extractEmail('google', { email: 'A@x.com', email_verified: true })).toBe('a@x.com');
    expect(extractEmail('google', { email: 'a@x.com', email_verified: false })).toBeNull();
    expect(extractEmail('google', { email: 'a@x.com' })).toBeNull();
  });

  it('reads email or preferred_username from Microsoft work accounts', () => {
    expect(extractEmail('microsoft', { email: 'b@corp.com' })).toBe('b@corp.com');
    expect(extractEmail('microsoft', { preferred_username: 'C@Corp.com' })).toBe('c@corp.com');
    expect(extractEmail('microsoft', { preferred_username: 'not-an-email' })).toBeNull();
    expect(extractEmail('microsoft', { email: 'b@corp.com', email_verified: false })).toBeNull();
  });

  it('enables only providers with credentials', async () => {
    const configs = ssoConfigsFrom(
      { google: { clientId: 'id', clientSecret: 'secret' }, microsoft: { clientId: 'id' } },
      (p) => `http://localhost/cb/${p}`,
    );
    const reg = new SsoRegistry(configs);
    expect(reg.enabled()).toEqual(['google']);
    expect(await reg.get('microsoft')).toBeNull();
  });
});

describe('impersonation assertions', () => {
  const claims = {
    impersonationId: '11111111-1111-4111-8111-111111111111',
    personId: '22222222-2222-4222-8222-222222222222',
    tenantId: '33333333-3333-4333-8333-333333333333',
    staffId: '44444444-4444-4444-8444-444444444444',
    staffName: 'Sam Support',
    ticketRef: 'T-1042',
    reason: 'Parent cannot see the fee receipt',
    endsAt: new Date(Math.floor(Date.now() / 1000) * 1000 + 30 * 60_000),
  };

  it('round-trips for the right region only', async () => {
    const keys = await generateAssertionKeyPair();
    const token = await (await ImpersonationSigner.fromPem(keys.privateKeyPem)).sign('in', claims);
    const verified = await (
      await ImpersonationVerifier.fromPem(keys.publicKeyPem, 'in')
    ).verify(token);
    expect(verified).toMatchObject(claims);
    await expect(
      (await ImpersonationVerifier.fromPem(keys.publicKeyPem, 'us')).verify(token),
    ).rejects.toThrow();
  });

  it('is never interchangeable with a sign-in assertion, even with the same key', async () => {
    const keys = await generateAssertionKeyPair();
    const imp = await (await ImpersonationSigner.fromPem(keys.privateKeyPem)).sign('in', claims);
    await expect(
      (await AssertionVerifier.fromPem(keys.publicKeyPem, 'in')).verify(imp),
    ).rejects.toThrow();
    const login = await (
      await AssertionSigner.fromPem(keys.privateKeyPem)
    ).sign(claims.personId, 'in', ['otp']);
    await expect(
      (await ImpersonationVerifier.fromPem(keys.publicKeyPem, 'in')).verify(login),
    ).rejects.toThrow();
  });
});

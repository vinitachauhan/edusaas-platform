import { describe, expect, it } from 'vitest';
import {
  AssertionSigner,
  AssertionVerifier,
  generateAssertionKeyPair,
  generateOtp,
  hashToken,
  identifierHmac,
  maskIdentifier,
  normalizeIdentifier,
  safeEqual,
} from '../src/index';

const PEPPER = 'p'.repeat(32);

describe('identifiers', () => {
  it('normalises emails and phones', () => {
    expect(normalizeIdentifier('  Asha.Rao@Example.COM ')).toEqual({
      kind: 'email',
      value: 'asha.rao@example.com',
    });
    expect(normalizeIdentifier('+91 98765-43210')).toEqual({
      kind: 'phone',
      value: '+919876543210',
    });
    expect(normalizeIdentifier('0091 9876543210')).toEqual({
      kind: 'phone',
      value: '+919876543210',
    });
    expect(normalizeIdentifier('09876543210', '91')).toEqual({
      kind: 'phone',
      value: '+919876543210',
    });
    expect(normalizeIdentifier('(415) 555-0134', '1')).toEqual({
      kind: 'phone',
      value: '+14155550134',
    });
  });

  it('rejects junk and phones without a country code', () => {
    expect(() => normalizeIdentifier('not-an-email@')).toThrow();
    expect(() => normalizeIdentifier('9876543210')).toThrow();
    expect(() => normalizeIdentifier('+12')).toThrow();
  });

  it('hashes identically regardless of formatting, and differently per kind', () => {
    const a = identifierHmac(PEPPER, normalizeIdentifier('ASHA@example.com'));
    const b = identifierHmac(PEPPER, normalizeIdentifier('asha@example.com '));
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(() => identifierHmac('short', normalizeIdentifier('a@b.co'))).toThrow();
  });

  it('masks for display', () => {
    expect(maskIdentifier(normalizeIdentifier('asha@example.com'))).toBe('a***@example.com');
    expect(maskIdentifier(normalizeIdentifier('+919876543210'))).toBe('+91******10');
  });
});

describe('tokens', () => {
  it('generates OTPs and compares secrets in constant time', () => {
    expect(generateOtp()).toMatch(/^\d{6}$/);
    expect(hashToken('x')).toHaveLength(64);
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('abc', 'abcd')).toBe(false);
  });
});

describe('identity assertions', () => {
  it('round-trips for the intended region only', async () => {
    const keys = await generateAssertionKeyPair();
    const signer = await AssertionSigner.fromPem(keys.privateKeyPem);
    const token = await signer.sign('person-1', 'us', ['otp']);

    const us = await AssertionVerifier.fromPem(keys.publicKeyPem, 'us');
    expect(await us.verify(token)).toMatchObject({
      personId: 'person-1',
      region: 'us',
      amr: ['otp'],
    });

    const india = await AssertionVerifier.fromPem(keys.publicKeyPem, 'in');
    await expect(india.verify(token)).rejects.toThrow();
  });

  it('rejects a token signed with another key', async () => {
    const a = await generateAssertionKeyPair();
    const b = await generateAssertionKeyPair();
    const token = await (await AssertionSigner.fromPem(a.privateKeyPem)).sign('p', 'in', ['pwd']);
    await expect(
      (await AssertionVerifier.fromPem(b.publicKeyPem, 'in')).verify(token),
    ).rejects.toThrow();
  });
});

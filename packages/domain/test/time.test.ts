import { describe, expect, it } from 'vitest';
import { localDate, resolveDisplayTimeZone } from '../src/index';

describe('time', () => {
  const instant = new Date('2026-12-23T20:00:00Z');

  it('gives the local calendar date per tenant time zone', () => {
    expect(localDate(instant, 'Asia/Kolkata')).toBe('2026-12-24');
    expect(localDate(instant, 'America/Los_Angeles')).toBe('2026-12-23');
  });

  it('lets a user override the tenant zone', () => {
    expect(resolveDisplayTimeZone('Asia/Kolkata', 'America/Los_Angeles')).toBe(
      'America/Los_Angeles',
    );
    expect(resolveDisplayTimeZone('Asia/Kolkata', null)).toBe('Asia/Kolkata');
    expect(() => resolveDisplayTimeZone('Mars/Base')).toThrow();
  });
});

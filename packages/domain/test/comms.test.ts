import { describe, expect, it } from 'vitest';
import {
  audienceIncludes,
  creditCost,
  isOpen,
  nextOpening,
  nextRunAt,
  ptmSlots,
  smsSize,
  validateWindows,
} from '../src';

describe('SMS segments and credits', () => {
  it('counts GSM-7 at 160 per single segment and 153 when split', () => {
    expect(smsSize('a'.repeat(160))).toEqual({ encoding: 'gsm7', length: 160, segments: 1 });
    expect(smsSize('a'.repeat(161)).segments).toBe(2);
    expect(smsSize('a'.repeat(306)).segments).toBe(2);
    expect(smsSize('a'.repeat(307)).segments).toBe(3);
  });

  it('counts extension characters twice', () => {
    expect(smsSize('{}').length).toBe(4);
    expect(smsSize('\u20ac'.repeat(80)).segments).toBe(1);
    expect(smsSize('\u20ac'.repeat(81)).segments).toBe(2);
  });

  it('sends anything outside GSM-7 as UCS-2 at 70, or 67 when split', () => {
    const hindi = '\u0928\u092e\u0938\u094d\u0924\u0947';
    expect(smsSize(hindi).encoding).toBe('ucs2');
    expect(smsSize('\u20b9'.repeat(70)).segments).toBe(1);
    expect(smsSize('\u20b9'.repeat(71)).segments).toBe(2);
    expect(smsSize('\u20b9'.repeat(134)).segments).toBe(2);
    expect(smsSize('\u20b9'.repeat(135)).segments).toBe(3);
  });

  it('charges SMS per segment and WhatsApp one per message', () => {
    expect(creditCost('sms', 'a'.repeat(200))).toBe(2);
    expect(creditCost('whatsapp', 'a'.repeat(2000))).toBe(1);
  });
});

describe('office hours', () => {
  const tz = 'Asia/Kolkata';
  const weekdays = [1, 2, 3, 4, 5].map((weekday) => ({ weekday, start: '15:00', end: '17:00' }));

  it('is open inside a window in the tenant time zone', () => {
    // 2026-12-21 is a Monday. 16:00 IST = 10:30 UTC.
    expect(isOpen(weekdays, new Date('2026-12-21T10:30:00Z'), tz)).toBe(true);
    expect(isOpen(weekdays, new Date('2026-12-21T11:30:00Z'), tz)).toBe(false);
    expect(isOpen([], new Date(), tz)).toBe(true);
  });

  it('finds the next opening, skipping the weekend', () => {
    // Friday 18:00 IST -> Monday 15:00 IST (09:30 UTC).
    expect(nextOpening(weekdays, new Date('2026-12-25T12:30:00Z'), tz)?.toISOString()).toBe(
      '2026-12-28T09:30:00.000Z',
    );
    const inside = new Date('2026-12-21T10:30:00Z');
    expect(nextOpening(weekdays, inside, tz)).toBe(inside);
    expect(nextOpening([], inside, tz)).toBeNull();
  });

  it('validates windows', () => {
    expect(validateWindows(weekdays)).toEqual([]);
    expect(validateWindows([{ weekday: 8, start: '9:00', end: '08:00' }])).toHaveLength(2);
    expect(validateWindows([{ weekday: 1, start: '10:00', end: '09:00' }])[0]).toMatch(/after/);
  });
});

describe('PTM slots', () => {
  it('makes back-to-back slots and drops a part-slot', () => {
    const s = ptmSlots(new Date('2026-12-26T04:00:00Z'), new Date('2026-12-26T05:05:00Z'), 10);
    expect(s).toHaveLength(6);
    expect(s[5]!.end.toISOString()).toBe('2026-12-26T05:00:00.000Z');
  });
});

describe('report schedules', () => {
  const tz = 'America/Los_Angeles';
  it('runs daily at the hour in the tenant time zone', () => {
    // 07:00 PST = 15:00 UTC.
    expect(
      nextRunAt(
        { frequency: 'daily', hour: 7 },
        new Date('2026-12-21T16:00:00Z'),
        tz,
      ).toISOString(),
    ).toBe('2026-12-22T15:00:00.000Z');
  });
  it('runs weekly on the weekday and monthly on the day', () => {
    const after = new Date('2026-12-21T16:00:00Z'); // Monday
    expect(nextRunAt({ frequency: 'weekly', weekday: 5, hour: 7 }, after, tz).toISOString()).toBe(
      '2026-12-25T15:00:00.000Z',
    );
    expect(nextRunAt({ frequency: 'monthly', monthDay: 1, hour: 7 }, after, tz).toISOString()).toBe(
      '2027-01-01T15:00:00.000Z',
    );
  });
});

describe('audiences', () => {
  it('reaches everyone when empty, else matching kinds', () => {
    expect(audienceIncludes([], ['staff'])).toBe(true);
    expect(audienceIncludes(['parents'], ['staff'])).toBe(false);
    expect(audienceIncludes(['parents', 'staff'], ['staff'])).toBe(true);
  });
});

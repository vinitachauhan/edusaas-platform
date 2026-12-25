import { describe, expect, it } from 'vitest';
import {
  ALWAYS_OPEN,
  addBusinessMinutes,
  businessMinutesBetween,
  CalendarError,
  DEFAULT_HOURS,
  dueAt,
  isOpen,
  pauseClock,
  resolvePolicy,
  responseTarget,
  resumeClock,
  type SlaPolicy,
  startClock,
  type SupportCalendar,
  usedMinutes,
  validateCalendar,
} from '../src/index';

const IST = 'Asia/Kolkata';
const LA = 'America/Los_Angeles';
const india: SupportCalendar = { hours: DEFAULT_HOURS, holidays: ['2027-01-26'] };
const us: SupportCalendar = { hours: DEFAULT_HOURS, holidays: ['2027-07-05'] };
const H = 60;

describe('business minutes in the tenant timezone', () => {
  it('carries a Friday-evening India ticket into Saturday (a support day)', () => {
    // Fri 2027-01-08 17:30 IST = 12:00Z; 8 business hours → Sat 17:30 IST.
    const due = addBusinessMinutes(new Date('2027-01-08T12:00:00Z'), 8 * H, india, IST);
    expect(due.toISOString()).toBe('2027-01-09T12:00:00.000Z');
  });

  it('skips Sunday and a holiday', () => {
    // Sat 2027-01-23 17:00 IST: 1 h Saturday, Sunday closed, 8 h Monday 25th,
    // Tue 26th (Republic Day) a holiday, then 1 h from Wed 10:00 → Wed 11:00 IST = 05:30Z.
    const due = addBusinessMinutes(new Date('2027-01-23T11:30:00Z'), 10 * H, india, IST);
    expect(due.toISOString()).toBe('2027-01-27T05:30:00.000Z');
  });

  it('starts the clock at opening time for a ticket raised out of hours', () => {
    // Tue 2027-01-05 07:00 IST (01:30Z): nothing counts until 10:00 IST (04:30Z).
    const due = addBusinessMinutes(new Date('2027-01-05T01:30:00Z'), 60, india, IST);
    expect(due.toISOString()).toBe('2027-01-05T05:30:00.000Z');
  });

  it('gives the same instant different deadlines in different timezones', () => {
    const raised = new Date('2027-01-05T06:00:00Z'); // 11:30 IST; Mon 22:00 PST
    expect(addBusinessMinutes(raised, 60, india, IST).toISOString()).toBe(
      '2027-01-05T07:00:00.000Z',
    );
    // Los Angeles is closed until Tue 10:00 PST (18:00Z), due 11:00 PST.
    expect(addBusinessMinutes(raised, 60, us, LA).toISOString()).toBe('2027-01-05T19:00:00.000Z');
  });

  it('keeps 10:00 local across the US daylight-saving change', () => {
    // Sat 2027-03-13 17:00 PST (UTC−8) = Sun 01:00Z. 1 h on Saturday, Sunday closed
    // (clocks change that night), then Mon 10:00 PDT (UTC−7) + 3 h = 13:00 PDT = 20:00Z.
    const due = addBusinessMinutes(new Date('2027-03-14T01:00:00Z'), 4 * H, us, LA);
    expect(due.toISOString()).toBe('2027-03-15T20:00:00.000Z');
  });

  it('skips a US holiday in the tenant timezone', () => {
    // Sat 2027-07-03 17:30 PDT = 00:30Z Sun; 30 min Sat, Sun closed, Mon 5 Jul holiday,
    // Tue 10:00 PDT + 30 min = 17:30Z.
    const due = addBusinessMinutes(new Date('2027-07-04T00:30:00Z'), 60, us, LA);
    expect(due.toISOString()).toBe('2027-07-06T17:30:00.000Z');
  });

  it('counts business minutes between two instants', () => {
    // Fri 17:00 IST → Mon 11:00 IST: Fri 1 h + Sat 8 h + Mon 1 h = 600 min.
    expect(
      businessMinutesBetween(
        new Date('2027-01-08T11:30:00Z'),
        new Date('2027-01-11T05:30:00Z'),
        india,
        IST,
      ),
    ).toBe(600);
    expect(
      businessMinutesBetween(
        new Date('2027-01-11T05:30:00Z'),
        new Date('2027-01-08T11:30:00Z'),
        india,
        IST,
      ),
    ).toBe(0);
  });

  it('counts every minute for 24x7 P1 support', () => {
    const due = addBusinessMinutes(new Date('2027-01-10T20:00:00Z'), 30, ALWAYS_OPEN, IST);
    expect(due.toISOString()).toBe('2027-01-10T20:30:00.000Z');
  });

  it('knows when support is open', () => {
    expect(isOpen(new Date('2027-01-11T05:30:00Z'), india, IST)).toBe(true); // Mon 11:00
    expect(isOpen(new Date('2027-01-10T05:30:00Z'), india, IST)).toBe(false); // Sunday
    expect(isOpen(new Date('2027-01-26T05:30:00Z'), india, IST)).toBe(false); // holiday
  });

  it('refuses a calendar with no hours rather than looping', () => {
    expect(() => addBusinessMinutes(new Date(), 60, { hours: {}, holidays: [] }, IST)).toThrow(
      CalendarError,
    );
    expect(() => addBusinessMinutes(new Date(), 60, india, 'Mars/Olympus')).toThrow(CalendarError);
  });
});

describe('the SLA clock pauses only while waiting on the tenant', () => {
  it('resumes with the minutes that were left', () => {
    // Mon 2027-01-11 10:00 IST, 4 h target. Paused at 11:00 (1 h used), resumed Tue 10:00.
    const start = startClock(new Date('2027-01-11T04:30:00Z'));
    expect(dueAt(start, 4 * H, india, IST)?.toISOString()).toBe('2027-01-11T08:30:00.000Z');
    const paused = pauseClock(start, new Date('2027-01-11T05:30:00Z'), india, IST);
    expect(paused.elapsedMinutes).toBe(60);
    expect(dueAt(paused, 4 * H, india, IST)).toBeNull();
    const resumed = resumeClock(paused, new Date('2027-01-12T04:30:00Z'));
    expect(dueAt(resumed, 4 * H, india, IST)?.toISOString()).toBe('2027-01-12T07:30:00.000Z');
    expect(usedMinutes(resumed, new Date('2027-01-12T05:30:00Z'), india, IST)).toBe(120);
  });
});

describe('calendars and policies', () => {
  it('reports every problem in a calendar', () => {
    expect(validateCalendar(india)).toEqual([]);
    expect(
      validateCalendar({
        hours: {
          mon: [['18:00', '10:00']],
          tue: [
            ['10:00', '14:00'],
            ['13:00', '18:00'],
          ],
          fri: [['9', '17:00']],
        },
        holidays: ['2027-13-01'],
      }),
    ).toEqual([
      'mon: closing time must be after opening time',
      'tue: hours overlap',
      'fri: Invalid time "9" (use HH:MM)',
      'Invalid holiday date "2027-13-01"',
    ]);
  });

  const policy = (over: Partial<SlaPolicy>): SlaPolicy => ({
    id: 'x',
    planKey: null,
    country: null,
    tenantId: null,
    firstResponseMinutes: 480,
    p1ResponseMinutes: 480,
    p1Always: false,
    resolutionMinutes: null,
    ...over,
  });

  it('picks the most specific policy', () => {
    const all = [
      policy({ id: 'default' }),
      policy({ id: 'growth', planKey: 'growth' }),
      policy({ id: 'growth-us', planKey: 'growth', country: 'US' }),
      policy({ id: 'us', country: 'US' }),
      policy({ id: 'tenant', tenantId: 't1' }),
    ];
    const pick = (tenantId: string, planKey: string, country: string) =>
      resolvePolicy(all, { tenantId, planKey, country })?.id;
    expect(pick('t1', 'growth', 'US')).toBe('tenant');
    expect(pick('t2', 'growth', 'US')).toBe('growth-us');
    expect(pick('t2', 'growth', 'IN')).toBe('growth');
    expect(pick('t2', 'solo', 'US')).toBe('us');
    expect(pick('t2', 'solo', 'IN')).toBe('default');
  });

  it('uses the P1 target and its 24x7 flag only for P1', () => {
    const p = policy({ firstResponseMinutes: 60, p1ResponseMinutes: 30, p1Always: true });
    expect(responseTarget(p, 'P1')).toEqual({ minutes: 30, always: true });
    expect(responseTarget(p, 'P3')).toEqual({ minutes: 60, always: false });
  });
});

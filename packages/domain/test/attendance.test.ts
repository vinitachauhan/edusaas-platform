import { describe, expect, it } from 'vitest';
import {
  allClashes,
  findClashes,
  isoWeekday,
  summarise,
  locksAt,
  mergeRecords,
  type SlotLike,
  timesOverlap,
  zonedTimeToUtc,
} from '../src';

const slot = (id: string, over: Partial<SlotLike> = {}): SlotLike => ({
  id,
  weekday: 1,
  startsAt: '09:00',
  endsAt: '09:45',
  groupId: 'g1',
  staffId: 't1',
  roomId: 'r1',
  ...over,
});
const related = (a: string, b: string) =>
  a === b || (a === 'class6' && b === 'g1') || (a === 'g1' && b === 'class6');

describe('timetable clashes', () => {
  it('treats periods as half-open', () => {
    expect(timesOverlap('09:00', '10:00', '10:00', '10:45')).toBe(false);
    expect(timesOverlap('09:00', '10:00', '09:59', '10:45')).toBe(true);
  });

  it('finds teacher, room and group clashes by clock time, not period', () => {
    const c = findClashes(
      slot('new', { groupId: 'g2', roomId: 'r2', startsAt: '09:30', endsAt: '10:15' }),
      [
        slot('a'),
        slot('b', { staffId: 't2', roomId: 'r9', groupId: 'class6', startsAt: '09:40' }),
        slot('c', { weekday: 2 }),
        slot('d', { startsAt: '10:15', endsAt: '11:00' }),
      ],
      related,
    );
    expect(c).toEqual([{ slotId: 'a', reasons: ['teacher'] }]);
    const parent = findClashes(
      slot('x', { staffId: 't9', roomId: null }),
      [slot('p', { groupId: 'class6', staffId: 't8', roomId: null })],
      related,
    );
    expect(parent).toEqual([{ slotId: 'p', reasons: ['group'] }]);
  });

  it('lists each clashing pair once', () => {
    expect(allClashes([slot('a'), slot('b'), slot('c', { weekday: 3 })], related)).toEqual([
      { a: 'a', b: 'b', reasons: ['teacher', 'room', 'group'] },
    ]);
  });

  it('numbers weekdays from Monday', () => {
    expect(isoWeekday('2026-12-21')).toBe(1);
    expect(isoWeekday('2026-12-27')).toBe(7);
  });
});

describe('offline merge', () => {
  const server = new Map([
    ['s1', { status: 'present' as const, changedInVersion: 1 }],
    ['s2', { status: 'present' as const, changedInVersion: 3 }],
  ]);

  it('applies changes to records nobody touched since the device last looked', () => {
    const r = mergeRecords(server, [{ studentId: 's1', status: 'absent' }], 2);
    expect(r.apply).toEqual([{ studentId: 's1', status: 'absent' }]);
    expect(r.conflicts).toEqual([]);
  });

  it('keeps a newer server change and reports it', () => {
    const r = mergeRecords(server, [{ studentId: 's2', status: 'absent' }], 2);
    expect(r.apply).toEqual([]);
    expect(r.conflicts).toEqual([{ studentId: 's2', kept: 'present', yours: 'absent' }]);
  });

  it('treats a register created on the device as having seen nothing', () => {
    const r = mergeRecords(
      server,
      [
        { studentId: 's1', status: 'present' },
        { studentId: 's2', status: 'late' },
        { studentId: 's3', status: 'absent' },
      ],
      null,
    );
    expect(r.unchanged).toBe(1);
    expect(r.conflicts.map((c) => c.studentId)).toEqual(['s2']);
    expect(r.apply).toEqual([{ studentId: 's3', status: 'absent' }]);
  });
});

describe('lock times', () => {
  it('converts wall-clock times in a zone, across DST', () => {
    expect(zonedTimeToUtc('2026-12-24', '18:00', 'Asia/Kolkata').toISOString()).toBe(
      '2026-12-24T12:30:00.000Z',
    );
    expect(zonedTimeToUtc('2026-07-01', '18:00', 'America/New_York').toISOString()).toBe(
      '2026-07-01T22:00:00.000Z',
    );
    expect(zonedTimeToUtc('2026-12-01', '18:00', 'America/New_York').toISOString()).toBe(
      '2026-12-01T23:00:00.000Z',
    );
  });

  it('locks daily registers at the set time and periods after they end', () => {
    const s = { dailyLockTime: '18:00', periodLockMinutes: 120 };
    expect(locksAt('daily', '2026-12-24', 'Asia/Kolkata', s).toISOString()).toBe(
      '2026-12-24T12:30:00.000Z',
    );
    expect(locksAt('period', '2026-12-24', 'Asia/Kolkata', s, '10:15:00').toISOString()).toBe(
      '2026-12-24T06:45:00.000Z',
    );
  });
});

describe('summarise', () => {
  it('counts late as attended, half days as half and leaves excused days out', () => {
    const s = summarise(['present', 'late', 'half_day', 'absent', 'excused']);
    expect(s).toMatchObject({ total: 5, present: 1, absent: 1, excused: 1 });
    expect(s.percent).toBe(62.5);
    expect(summarise([]).percent).toBeNull();
    expect(summarise(['excused']).percent).toBeNull();
  });
});

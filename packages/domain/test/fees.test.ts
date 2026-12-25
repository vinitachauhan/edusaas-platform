import { describe, expect, it } from 'vitest';
import {
  addDays,
  allocatePayment,
  applyConcessions,
  assertBalanced,
  daysBetween,
  financialYear,
  fineDue,
  invoiceStatus,
  netPostings,
  receiptNumber,
  reminderStage,
  reverseAllocations,
} from '../src/fees';

describe('dates and receipt numbers', () => {
  it('counts calendar days across months and leap years', () => {
    expect(daysBetween('2026-12-24', '2027-01-03')).toBe(10);
    expect(daysBetween('2028-02-28', '2028-03-01')).toBe(2);
    expect(daysBetween('2027-01-03', '2026-12-24')).toBe(-10);
    expect(addDays('2026-12-30', 3)).toBe('2027-01-02');
  });

  it('labels financial years for April and January starts', () => {
    expect(financialYear('2026-03-31')).toBe('2025-26');
    expect(financialYear('2026-04-01')).toBe('2026-27');
    expect(financialYear('2099-12-01')).toBe('2099-00');
    expect(financialYear('2026-04-01', 1)).toBe('2026');
    expect(() => financialYear('2026-04-01', 13)).toThrow();
  });

  it('pads receipt numbers', () => {
    expect(receiptNumber('RCT', '2026-27', 123)).toBe('RCT/2026-27/000123');
    expect(() => receiptNumber('RCT', '2026-27', 0)).toThrow();
  });
});

describe('fines', () => {
  const flat = { kind: 'flat' as const, amountMinor: 500_00, graceDays: 5, capMinor: null };
  const daily = { kind: 'per_day' as const, amountMinor: 10_00, graceDays: 0, capMinor: 200_00 };

  it('charges nothing in the grace period or once the fee is paid', () => {
    expect(fineDue(flat, '2026-12-01', '2026-12-06', 1000_00)).toBe(0);
    expect(fineDue(flat, '2026-12-01', '2026-12-07', 1000_00)).toBe(500_00);
    expect(fineDue(flat, '2026-12-01', '2026-12-30', 0)).toBe(0);
    expect(fineDue(null, '2026-12-01', '2026-12-30', 1000_00)).toBe(0);
  });

  it('counts days late and stops at the cap', () => {
    expect(fineDue(daily, '2026-12-01', '2026-12-04', 1)).toBe(30_00);
    expect(fineDue(daily, '2026-12-01', '2027-03-01', 1)).toBe(200_00);
  });
});

describe('concessions', () => {
  const lines = [
    { headId: 'tuition', grossMinor: 10_000_00 },
    { headId: 'transport', grossMinor: 2_000_00 },
  ];

  it('applies percentages first, then fixed amounts, never below zero', () => {
    const r = applyConcessions(lines, [
      { id: 'fixed', kind: 'fixed', value: 9_500_00, headIds: [] },
      { id: 'sibling', kind: 'percent', value: 10, headIds: ['tuition'] },
    ]);
    expect(r[0]).toMatchObject({ concessionMinor: 10_000_00 });
    expect(r[0]!.parts).toEqual([
      { concessionId: 'sibling', amountMinor: 1_000_00 },
      { concessionId: 'fixed', amountMinor: 9_000_00 },
    ]);
    expect(r[1]).toMatchObject({ concessionMinor: 500_00 });
  });

  it('rounds percentages down to whole minor units', () => {
    const r = applyConcessions(
      [{ headId: 'h', grossMinor: 333 }],
      [{ id: 'c', kind: 'percent', value: 12.5, headIds: [] }],
    );
    expect(r[0]!.concessionMinor).toBe(41);
  });
});

describe('allocation', () => {
  const invoices = [
    { id: 'b', dueOn: '2026-07-01', principalOutstanding: 5_000_00, fineOutstanding: 0 },
    { id: 'a', dueOn: '2026-04-01', principalOutstanding: 5_000_00, fineOutstanding: 500_00 },
  ];

  it('pays the oldest invoice first, fine before fee, and keeps the rest as an advance', () => {
    expect(allocatePayment(invoices, 7_000_00)).toEqual({
      allocations: [
        { invoiceId: 'a', fineMinor: 500_00, principalMinor: 5_000_00 },
        { invoiceId: 'b', fineMinor: 0, principalMinor: 1_500_00 },
      ],
      advanceMinor: 0,
    });
    expect(allocatePayment(invoices, 12_000_00).advanceMinor).toBe(1_500_00);
    expect(() => allocatePayment(invoices, 0)).toThrow();
  });

  it('refunds newest allocations first, fee before fine, then the advance', () => {
    const r = reverseAllocations(
      [
        { invoiceId: 'a', fineMinor: 500_00, principalMinor: 5_000_00, order: 1 },
        { invoiceId: 'b', fineMinor: 0, principalMinor: 1_500_00, order: 2 },
      ],
      2_000_00,
    );
    expect(r.reversed).toEqual([
      { invoiceId: 'b', fineMinor: 0, principalMinor: 1_500_00 },
      { invoiceId: 'a', fineMinor: 0, principalMinor: 500_00 },
    ]);
    expect(reverseAllocations([], 100).fromAdvanceMinor).toBe(100);
  });

  it('derives invoice status', () => {
    expect(invoiceStatus({ cancelled: false, netMinor: 100, fineMinor: 10, paidMinor: 110 })).toBe(
      'paid',
    );
    expect(invoiceStatus({ cancelled: false, netMinor: 100, fineMinor: 10, paidMinor: 100 })).toBe(
      'partly_paid',
    );
    expect(invoiceStatus({ cancelled: false, netMinor: 0, fineMinor: 0, paidMinor: 0 })).toBe(
      'paid',
    );
    expect(invoiceStatus({ cancelled: true, netMinor: 100, fineMinor: 0, paidMinor: 0 })).toBe(
      'cancelled',
    );
  });
});

describe('ledger helpers', () => {
  it('refuses unbalanced or zero postings', () => {
    expect(() =>
      assertBalanced([
        { accountKey: 'cash', amountMinor: 100 },
        { accountKey: 'receivable', amountMinor: -100 },
      ]),
    ).not.toThrow();
    expect(() =>
      assertBalanced([
        { accountKey: 'cash', amountMinor: 100 },
        { accountKey: 'receivable', amountMinor: -99 },
      ]),
    ).toThrow(/off by 1/);
    expect(() => assertBalanced([{ accountKey: 'cash', amountMinor: 0 }])).toThrow();
  });

  it('nets postings per account', () => {
    expect(
      netPostings([
        { accountKey: 'r', amountMinor: 100 },
        { accountKey: 'i', amountMinor: -100 },
        { accountKey: 'r', amountMinor: -100 },
        { accountKey: 'c', amountMinor: 100 },
      ]),
    ).toEqual([
      { accountKey: 'i', amountMinor: -100 },
      { accountKey: 'c', amountMinor: 100 },
    ]);
  });

  it('finds reminder stages', () => {
    expect(reminderStage('2026-12-24', '2026-12-21', [-3, 0, 7])).toBe(-3);
    expect(reminderStage('2026-12-24', '2026-12-22', [-3, 0, 7])).toBeNull();
  });
});

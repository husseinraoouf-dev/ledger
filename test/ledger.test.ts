import { describe, expect, it } from '@effect/vitest';
import { type Entry, Ledger } from '../src/ledger.ts';

const base = { account: 'ACC-001', source: 'test' } as const;

function entry(
  id: string,
  amount: number,
  bookingDay: number,
  valueDay: number,
): Omit<Entry, 'seq'> {
  return { ...base, id, kind: amount > 0 ? 'CREDIT' : 'DEBIT', amount, bookingDay, valueDay };
}

describe('Ledger', () => {
  it('sums value-dated balances from entries', () => {
    const ledger = new Ledger();
    ledger.append(entry('E1', 120_000, 1, 1));
    ledger.append(entry('E2', -95_000, 1, 1));
    ledger.append(entry('E4', 40_000, 3, 3));
    expect(ledger.balance('ACC-001', { valueDay: 1 })).toBe(25_000);
    expect(ledger.balance('ACC-001', { valueDay: 2 })).toBe(25_000);
    expect(ledger.balance('ACC-001', { valueDay: 3 })).toBe(65_000);
  });

  it('a back-valued entry restates past days, and the old view stays reproducible', () => {
    const ledger = new Ledger();
    ledger.append(entry('E1', 120_000, 1, 1));
    ledger.append(entry('E2', -95_000, 1, 1));
    // Booked on Day 5, value-dated Day 2.
    ledger.append(entry('E7', -62_000, 5, 2));

    expect(ledger.balance('ACC-001', { valueDay: 2 })).toBe(-37_000);
    // What we believed about Day 2 at the end of Day 4: E7 was not yet booked.
    expect(ledger.balance('ACC-001', { valueDay: 2, asOfDay: 4 })).toBe(25_000);
  });

  it('is append-only: stored entries are frozen and ids are unique', () => {
    const ledger = new Ledger();
    const stored = ledger.append(entry('E1', 100, 1, 1));
    expect(Object.isFrozen(stored)).toBe(true);
    expect(() => {
      (stored as { amount: number }).amount = 999;
    }).toThrow(TypeError);
    expect(() => ledger.append(entry('E1', 100, 1, 1))).toThrow(/duplicate/);
    expect(ledger.entries.map((e) => e.seq)).toEqual([0]);
  });

  it('rejects zero, fractional and forward-dated entries as programming errors', () => {
    const ledger = new Ledger();
    expect(() => ledger.append(entry('A', 0, 1, 1))).toThrow(RangeError);
    expect(() => ledger.append(entry('B', 1.5, 1, 1))).toThrow(RangeError);
    expect(() => ledger.append(entry('C', 100, 2, 3))).toThrow(RangeError);
  });

  it('can exclude entries from a balance, e.g. a day’s own fee', () => {
    const ledger = new Ledger();
    ledger.append(entry('E1', -1_000, 1, 1));
    ledger.append({ ...base, id: 'F1', kind: 'FEE', amount: -2_500, bookingDay: 1, valueDay: 1 });
    expect(ledger.balance('ACC-001', { valueDay: 1 })).toBe(-3_500);
    expect(ledger.balance('ACC-001', { valueDay: 1, exclude: (e) => e.kind === 'FEE' })).toBe(
      -1_000,
    );
  });
});

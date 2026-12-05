import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { Engine, type EngineConfig } from '../src/engine.ts';
import type { Event } from '../src/events.ts';
import type { Entry } from '../src/ledger.ts';
import { formatDay } from '../src/report.ts';

const config: EngineConfig = {
  accounts: [
    { id: 'ACC-001', currency: 'AED' },
    { id: 'ACC-002', currency: 'BHD' },
  ],
  overdraftFee: { AED: 2_500 },
  dailyInterest: { numerator: 4, denominator: 10_000 },
  lastDay: 6,
};

const credit = (
  id: string,
  day: number,
  amount: string,
  valueDay = day,
): Extract<Event, { _tag: 'Credit' }> => ({
  _tag: 'Credit',
  id,
  day,
  account: 'ACC-001',
  currency: 'AED',
  amount,
  valueDay,
});

const debit = (id: string, day: number, amount: string, valueDay = day): Event => ({
  _tag: 'Debit',
  id,
  day,
  account: 'ACC-001',
  currency: 'AED',
  amount,
  valueDay,
});

describe('Engine: event intake', () => {
  it.effect('books credits and debits and reports each day’s closing balance', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      const reports = yield* engine.run([
        credit('E1', 1, '1200.00'),
        debit('E2', 1, '950.00'),
        credit('E4', 3, '400.00'),
      ]);
      expect(reports.map((r) => r.day)).toEqual([1, 2, 3, 4, 5, 6]);
      // Day 6 adds the capitalized interest: 0.10 + 0.10 + 0.26 x 4 = 1.24.
      expect(reports.map((r) => r.accounts[0]?.closing)).toEqual([
        25_000, 25_000, 65_000, 65_000, 65_000, 65_124,
      ]);
    }),
  );

  it.effect('an event for a later day closes every day in between first', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      yield* engine.submit(credit('E1', 1, '1.00'));
      yield* engine.submit(credit('E4', 3, '1.00'));
      expect(engine.day).toBe(3);
      expect(engine.reports.map((r) => r.day)).toEqual([1, 2]);
    }),
  );

  it.effect('a back-valued debit is booked today and restates its value day', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      yield* engine.submit(credit('E1', 1, '1200.00'));
      yield* engine.submit(debit('E2', 1, '950.00'));
      const outcome = yield* engine.submit(debit('E7', 5, '620.00', 2));
      expect(outcome.entries[0]).toMatchObject({ bookingDay: 5, valueDay: 2, amount: -62_000 });
      // Day 2 as known now, before any day-close processing: the first acceptance criterion.
      expect(engine.ledger.balance('ACC-001', { valueDay: 2 })).toBe(-37_000);
      expect(engine.ledger.balance('ACC-001', { valueDay: 2, asOfDay: 4 })).toBe(25_000);
    }),
  );

  it.effect('an event for a day already closed is a late arrival, booked on the current day', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      yield* engine.submit(credit('E9', 6, '1.00'));
      const outcome = yield* engine.submit({
        _tag: 'Credit',
        id: 'E10',
        day: 5,
        account: 'ACC-002',
        currency: 'BHD',
        amount: '10.000',
        valueDay: 5,
        instalments: 3,
      });
      expect(outcome.late).toBe(true);
      expect(outcome.entries.map((e) => [e.id, e.amount, e.bookingDay, e.valueDay])).toEqual([
        ['E10-1', 3_334, 6, 5],
        ['E10-2', 3_333, 6, 5],
        ['E10-3', 3_333, 6, 5],
      ]);
    }),
  );

  it.effect('bad input is rejected with a typed error and recorded on the day', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      const unknown = yield* Effect.flip(
        engine.submit({ ...credit('X1', 1, '1.00'), account: 'ACC-999' }),
      );
      expect(unknown._tag).toBe('UnknownAccount');
      const currency = yield* Effect.flip(
        engine.submit({ ...credit('X2', 1, '1.000'), currency: 'BHD' }),
      );
      expect(currency._tag).toBe('CurrencyMismatch');
      const precision = yield* Effect.flip(engine.submit(credit('X3', 1, '1.005')));
      expect(precision._tag).toBe('InvalidAmount');
      const future = yield* Effect.flip(engine.submit(credit('X4', 1, '1.00', 2)));
      expect(future._tag).toBe('ValueDateInFuture');
      const outside = yield* Effect.flip(engine.submit(credit('X5', 7, '1.00')));
      expect(outside._tag).toBe('OutsideWindow');

      const day1 = engine.closeDay();
      expect(day1.events.map((o) => o.status)).toEqual(Array.from({ length: 5 }, () => 'REJECTED'));
      expect(day1.errors).toHaveLength(5);
      expect(engine.ledger.entries).toHaveLength(0);
    }),
  );
});

const authorize = (id: string, day: number, authId: string, amount: string): Event => ({
  _tag: 'Authorization',
  id,
  day,
  account: 'ACC-001',
  currency: 'AED',
  authId,
  amount,
  valueDay: day,
});

const settle = (id: string, day: number, authId: string, amount: string): Event => ({
  _tag: 'Settlement',
  id,
  day,
  account: 'ACC-001',
  currency: 'AED',
  authId,
  amount,
  valueDay: day,
});

describe('Engine: authorizations and settlements', () => {
  it.effect(
    'Auth-A is approved with 50.00 left available, and the hold leaves the ledger alone',
    () =>
      Effect.gen(function* () {
        const engine = new Engine(config);
        yield* engine.submit(credit('E1', 1, '1200.00'));
        yield* engine.submit(debit('E2', 1, '950.00'));
        const outcome = yield* engine.submit(authorize('E3', 2, 'Auth-A', '200.00'));
        expect(outcome.status).toBe('APPROVED');
        const day2 = engine.closeDay();
        expect(day2.accounts[0]).toMatchObject({
          closing: 25_000,
          activeHolds: 20_000,
          available: 5_000,
        });
      }),
  );

  it.effect('the Auth-A settlement posts 185.00 and releases the whole 200.00 hold', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      yield* engine.submit(credit('E1', 1, '1200.00'));
      yield* engine.submit(debit('E2', 1, '950.00'));
      yield* engine.submit(authorize('E3', 2, 'Auth-A', '200.00'));
      yield* engine.submit(credit('E4', 3, '400.00'));
      const outcome = yield* engine.submit(settle('E5', 4, 'Auth-A', '185.00'));
      expect(outcome.status).toBe('SETTLED');
      const day4 = engine.closeDay();
      expect(day4.accounts[0]).toMatchObject({
        closing: 46_500,
        activeHolds: 0,
        available: 46_500,
      });
      expect(day4.authorizations).toMatchObject([
        { authId: 'Auth-A', status: 'SETTLED', settledAmount: 18_500, released: 1_500 },
      ]);
    }),
  );

  it.effect('a settlement for an unknown authorization is rejected and no money leaves', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      yield* engine.submit(credit('E1', 1, '1200.00'));
      const error = yield* Effect.flip(engine.submit(settle('E6', 4, 'Auth-Z', '180.00')));
      expect(error._tag).toBe('UnknownAuthorization');
      expect(engine.ledger.balance('ACC-001', { valueDay: 4 })).toBe(120_000);
      expect(engine.ledger.find('E6')).toBeUndefined();
    }),
  );

  it.effect('Auth-B is declined: after E7 the available balance is -155.00', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      for (const e of [
        credit('E1', 1, '1200.00'),
        debit('E2', 1, '950.00'),
        authorize('E3', 2, 'Auth-A', '200.00'),
        credit('E4', 3, '400.00'),
        settle('E5', 4, 'Auth-A', '185.00'),
        debit('E7', 5, '620.00', 2),
      ]) {
        yield* engine.submit(e);
      }
      expect(engine.available('ACC-001')).toBe(-15_500);
      const outcome = yield* engine.submit(authorize('E8', 5, 'Auth-B', '90.00'));
      expect(outcome.status).toBe('DECLINED');
      expect(engine.authorizations.activeHolds('ACC-001')).toBe(0);
      expect(engine.ledger.balance('ACC-001', { valueDay: 5 })).toBe(-15_500);
    }),
  );
});

const reverse = (id: string, day: number, target: string, valueDay: number): Event => ({
  _tag: 'Reversal',
  id,
  day,
  account: 'ACC-001',
  target,
  valueDay,
});

describe('Engine: reversals', () => {
  it.effect('E9 adds an opposite entry; E7 stays in the ledger and Day 2 nets back to 250.00', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      yield* engine.submit(credit('E1', 1, '1200.00'));
      yield* engine.submit(debit('E2', 1, '950.00'));
      yield* engine.submit(debit('E7', 5, '620.00', 2));
      const outcome = yield* engine.submit(reverse('E9', 6, 'E7', 2));
      expect(outcome.status).toBe('REVERSED');
      expect(outcome.entries[0]).toMatchObject({
        kind: 'REVERSAL',
        amount: 62_000,
        reverses: 'E7',
        bookingDay: 6,
        valueDay: 2,
      });
      expect(engine.ledger.find('E7')).toMatchObject({ amount: -62_000 });
      // Moving to Day 6 closed Day 5, which charged a fee value-dated Day 2.
      // That fee is reversed at Day 6's close (see the fee tests); leave it out here.
      const withoutFees = { valueDay: 2, exclude: (e: Entry) => e.kind === 'FEE' };
      expect(engine.ledger.balance('ACC-001', withoutFees)).toBe(25_000);
    }),
  );

  it.effect('an entry can be reversed only once, and only if it exists on the account', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      yield* engine.submit(debit('E7', 1, '620.00'));
      yield* engine.submit(reverse('E9', 1, 'E7', 1));
      const twice = yield* Effect.flip(engine.submit(reverse('E9b', 1, 'E7', 1)));
      expect(twice).toMatchObject({ _tag: 'AlreadyReversed', by: 'E9' });
      const missing = yield* Effect.flip(engine.submit(reverse('E9c', 1, 'E404', 1)));
      expect(missing._tag).toBe('ReversalTargetInvalid');
      const ofReversal = yield* Effect.flip(engine.submit(reverse('E9d', 1, 'E9', 1)));
      expect(ofReversal._tag).toBe('ReversalTargetInvalid');
    }),
  );

  it.effect('a reversal may not be value-dated before the entry it reverses', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      yield* engine.submit(debit('D1', 3, '100.00'));
      yield* engine.submit(credit('C1', 4, '500.00'));
      const early = yield* Effect.flip(engine.submit(reverse('R1', 4, 'D1', 2)));
      expect(early).toMatchObject({ _tag: 'ReversalTargetInvalid', target: 'D1' });
      expect(engine.ledger.entries.some((e) => e.source === 'R1')).toBe(false);
      // Same value day or later is fine: here the debit stands on Day 3 and is undone from Day 4.
      yield* engine.submit(reverse('R2', 4, 'D1', 4));
      // Day 3 still closed at -100.00, so its fee stands: -100.00 - 25.00.
      expect(engine.ledger.balance('ACC-001', { valueDay: 3 })).toBe(-12_500);
      // Day 4: -125.00 + 500.00 + 100.00 reversed.
      expect(engine.ledger.balance('ACC-001', { valueDay: 4 })).toBe(47_500);
    }),
  );

  it.effect('reversing a split event by its id reverses every part together', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      yield* engine.submit({ ...credit('C1', 1, '10.00'), instalments: 3 }); // 3.34 + 3.33 + 3.33
      const outcome = yield* engine.submit(reverse('R1', 2, 'C1', 1));
      expect(outcome.entries.map((e) => [e.id, e.amount, e.reverses])).toEqual([
        ['R1-1', -334, 'C1-1'],
        ['R1-2', -333, 'C1-2'],
        ['R1-3', -333, 'C1-3'],
      ]);
      expect(engine.ledger.balance('ACC-001', { valueDay: 2 })).toBe(0);
    }),
  );

  it.effect(
    'a part reversed on its own blocks reversing the whole event, rather than half-reversing it',
    () =>
      Effect.gen(function* () {
        const engine = new Engine(config);
        yield* engine.submit({ ...credit('C1', 1, '10.00'), instalments: 3 });
        yield* engine.submit(reverse('R1', 1, 'C1-2', 1)); // one part, by its entry id
        const error = yield* Effect.flip(engine.submit(reverse('R2', 1, 'C1', 1)));
        expect(error).toMatchObject({ _tag: 'AlreadyReversed', target: 'C1-2', by: 'R1' });
        expect(engine.ledger.balance('ACC-001', { valueDay: 1 })).toBe(667); // only C1-2 undone
      }),
  );
});

/** Events E1..E8 of the stream, for ACC-001. */
const throughE8: ReadonlyArray<Event> = [
  credit('E1', 1, '1200.00'),
  debit('E2', 1, '950.00'),
  authorize('E3', 2, 'Auth-A', '200.00'),
  credit('E4', 3, '400.00'),
  settle('E5', 4, 'Auth-A', '185.00'),
  settle('E6', 4, 'Auth-Z', '180.00'),
  debit('E7', 5, '620.00', 2),
  authorize('E8', 5, 'Auth-B', '90.00'),
];

const feeSummary = (entries: ReadonlyArray<Entry>) =>
  entries.map((e) => ({ kind: e.kind, amount: e.amount, valueDay: e.valueDay }));

describe('Engine: overdraft fees', () => {
  it.effect('no fee while every day closes at or above zero (Days 1-4)', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      // Feeding E1..E6 closes Days 1-3 on the way; close Day 4 explicitly.
      for (const e of throughE8.slice(0, 6)) yield* Effect.result(engine.submit(e));
      engine.closeDay();
      expect(engine.reports.map((r) => r.day)).toEqual([1, 2, 3, 4]);
      expect(engine.reports.flatMap((r) => r.accounts[0]?.fees ?? [])).toEqual([]);
    }),
  );

  it.effect('E7 causes three fees at Day 5 close: value Days 2, 4 and 5, not one', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      for (const e of throughE8) yield* Effect.result(engine.submit(e));
      const day5 = engine.closeDay();
      expect(day5.day).toBe(5);
      expect(feeSummary(day5.accounts[0]?.fees ?? [])).toEqual([
        { kind: 'FEE', amount: -2_500, valueDay: 2 }, // -370.00
        // Day 3: -370 - 25 + 400 = 5.00, no fee
        { kind: 'FEE', amount: -2_500, valueDay: 4 }, // 5 - 185 = -180.00
        { kind: 'FEE', amount: -2_500, valueDay: 5 }, // -180 - 25 = -205.00
      ]);
      expect(day5.accounts[0]?.fees.every((f) => f.bookingDay === 5)).toBe(true);
      expect(day5.accounts[0]?.closing).toBe(-23_000);
    }),
  );

  it.effect('a fee is charged at most once per value day, however many closes follow', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      yield* engine.submit(debit('X1', 1, '10.00'));
      expect(feeSummary(engine.closeDay().accounts[0]?.fees ?? [])).toEqual([
        { kind: 'FEE', amount: -2_500, valueDay: 1 },
      ]);
      // Day 2 is negative too, so it gets its own fee; Day 1 is not charged again.
      expect(feeSummary(engine.closeDay().accounts[0]?.fees ?? [])).toEqual([
        { kind: 'FEE', amount: -2_500, valueDay: 2 },
      ]);
    }),
  );

  it.effect('after E9, Day 6 close reverses the three fees that E7 caused', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      for (const e of throughE8) yield* Effect.result(engine.submit(e));
      yield* engine.submit(reverse('E9', 6, 'E7', 2));
      const day6 = engine.closeDay();
      expect(feeSummary(day6.accounts[0]?.fees ?? [])).toEqual([
        { kind: 'FEE_REVERSAL', amount: 2_500, valueDay: 2 },
        { kind: 'FEE_REVERSAL', amount: 2_500, valueDay: 4 },
        { kind: 'FEE_REVERSAL', amount: 2_500, valueDay: 5 },
      ]);
      expect(day6.accounts[0]?.fees.map((f) => f.reverses)).toEqual([
        'FEE:ACC-001:value-day-2:booked-day-5',
        'FEE:ACC-001:value-day-4:booked-day-5',
        'FEE:ACC-001:value-day-5:booked-day-5',
      ]);
      // 465.00 plus the 1.03 interest capitalized at the same close.
      expect(day6.accounts[0]?.closing).toBe(46_603);
      // Append-only: the three fees are still in the ledger next to their reversals.
      expect(engine.ledger.entries.filter((e) => e.kind === 'FEE')).toHaveLength(3);
    }),
  );

  it.effect('a day closing at exactly 0.00 is not negative, so it is not charged', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      yield* engine.submit(credit('X1', 1, '100.00'));
      yield* engine.submit(debit('X2', 1, '100.00'));
      const day1 = engine.closeDay();
      expect(day1.accounts[0]?.closing).toBe(0);
      expect(day1.accounts[0]?.fees).toEqual([]);
      // One fil below zero is charged.
      yield* engine.submit(debit('X3', 2, '0.01'));
      const day2 = engine.closeDay();
      expect(feeSummary(day2.accounts[0]?.fees ?? [])).toEqual([
        { kind: 'FEE', amount: -2_500, valueDay: 2 },
      ]);
    }),
  );

  it.effect(
    'Day 6 is tested after interest is capitalized: -0.20 plus 2.00 interest is no fee',
    () =>
      Effect.gen(function* () {
        const engine = new Engine(config);
        yield* engine.run([
          credit('X1', 1, '1000.00'), // earns 0.40 a day on Days 1-5: 2.00
          debit('X2', 6, '1000.20'), // Day 6 is at -0.20 before the interest credit
        ]);
        const day6 = engine.reports.at(-1)?.accounts[0];
        expect(day6?.capitalized?.amount).toBe(200);
        expect(day6?.fees).toEqual([]);
        expect(day6?.closing).toBe(180); // -0.20 + 2.00
      }),
  );

  it.effect('Day 6 still negative after the interest credit is charged', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      yield* engine.run([credit('X1', 1, '1000.00'), debit('X2', 6, '1002.20')]);
      const day6 = engine.reports.at(-1)?.accounts[0];
      expect(feeSummary(day6?.fees ?? [])).toEqual([{ kind: 'FEE', amount: -2_500, valueDay: 6 }]);
      expect(day6?.closing).toBe(-2_520); // -2.20 + 2.00 - 25.00
    }),
  );

  it.effect('a negative BHD account is reported, not charged an invented fee', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      yield* engine.submit({
        _tag: 'Debit',
        id: 'X1',
        day: 1,
        account: 'ACC-002',
        currency: 'BHD',
        amount: '1.000',
        valueDay: 1,
      });
      const day1 = engine.closeDay();
      expect(day1.accounts[1]?.fees).toEqual([]);
      expect(day1.errors).toMatchObject([
        {
          error: {
            _tag: 'OverdraftFeeNotConfigured',
            account: 'ACC-002',
            currency: 'BHD',
            valueDay: 1,
          },
        },
      ]);
      expect(day1.errors[0]?.eventId).toBeUndefined(); // a day-close problem, not an event's
    }),
  );
});

const interestSummary = (
  records: ReadonlyArray<{ kind: string; forDay: number; amount: number }>,
) => records.map((r) => [r.kind, r.forDay, r.amount]);

describe('Engine: interest accruals', () => {
  it.effect('accrues 0.04% a day on positive closing balances, rounded half-up', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      for (const e of throughE8.slice(0, 6)) yield* Effect.result(engine.submit(e));
      engine.closeDay(); // Day 4
      expect(engine.reports.map((r) => interestSummary(r.accounts[0]?.interest ?? []))).toEqual([
        [['ACCRUAL', 1, 10]], // 250.00 -> 0.10
        [['ACCRUAL', 2, 10]], // 250.00 -> 0.10 (the Auth-A hold doesn't touch the ledger)
        [['ACCRUAL', 3, 26]], // 650.00 -> 0.26
        [['ACCRUAL', 4, 19]], // 465.00 -> 0.186 -> 0.19
      ]);
    }),
  );

  it.effect('only positive balances earn: 0.00 earns nothing, a negative day earns nothing', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      yield* engine.submit(credit('X1', 1, '100.00'));
      yield* engine.submit(debit('X2', 1, '100.00')); // Day 1 closes at 0.00
      engine.closeDay();
      yield* engine.submit(debit('X3', 2, '100.00')); // Day 2 closes at -100.00
      engine.closeDay();
      yield* engine.submit(credit('X4', 3, '150.00')); // Day 3: -100.00 - 25.00 fee + 150.00 = 25.00
      engine.closeDay();
      expect(engine.reports.map((r) => interestSummary(r.accounts[0]?.interest ?? []))).toEqual([
        // 0.00 earns 0 whether the rule is "> 0" or ">= 0": this line documents, it can't discriminate.
        [['ACCRUAL', 1, 0]],
        // -100.00 would be charged -0.04 without the "positive only" guard. No debit interest.
        [['ACCRUAL', 2, 0]],
        [['ACCRUAL', 3, 1]], // 25.00 -> 0.01
      ]);
    }),
  );

  it.effect('E7 makes Days 2-4 earn less: Day 5 records adjustments totalling -0.55', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      for (const e of throughE8) yield* Effect.result(engine.submit(e));
      const day5 = engine.closeDay();
      expect(interestSummary(day5.accounts[0]?.interest ?? [])).toEqual([
        ['ADJUSTMENT', 2, -10], // -395.00 -> 0
        ['ADJUSTMENT', 3, -26], //    5.00 -> 0.002 -> 0.00
        ['ADJUSTMENT', 4, -19], // -205.00 -> 0
        ['ACCRUAL', 5, 0], //      -230.00 -> 0
      ]);
    }),
  );

  it.effect('E9 restores them: Day 6 records adjustments totalling +0.74, then 0.19', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      for (const e of throughE8) yield* Effect.result(engine.submit(e));
      yield* engine.submit(reverse('E9', 6, 'E7', 2));
      const day6 = engine.closeDay();
      expect(interestSummary(day6.accounts[0]?.interest ?? [])).toEqual([
        ['ADJUSTMENT', 2, 10],
        ['ADJUSTMENT', 3, 26],
        ['ADJUSTMENT', 4, 19],
        ['ADJUSTMENT', 5, 19], // Day 5 restated to 465.00
        ['ACCRUAL', 6, 19],
      ]);
      const total = engine.interest
        .filter((r) => r.account === 'ACC-001')
        .reduce((sum, r) => sum + r.amount, 0);
      expect(total).toBe(103); // 1.03 AED
    }),
  );

  it.effect('without adjustments the total would be 0.84: the trap they avoid', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      for (const e of throughE8) yield* Effect.result(engine.submit(e));
      yield* engine.submit(reverse('E9', 6, 'E7', 2));
      engine.closeDay();
      const accrualsOnly = engine.interest
        .filter((r) => r.account === 'ACC-001' && r.kind === 'ACCRUAL')
        .reduce((sum, r) => sum + r.amount, 0);
      expect(accrualsOnly).toBe(84); // 0.10 + 0.10 + 0.26 + 0.19 + 0 + 0.19
    }),
  );
});

describe('Engine: capitalization', () => {
  it.effect('Day 6 capitalizes 1.03 AED as one credit; ACC-001 closes at 466.03', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      yield* engine.run([...throughE8, reverse('E9', 6, 'E7', 2)]);
      const day6 = engine.reports.at(-1)?.accounts[0];
      expect(day6?.capitalized).toMatchObject({
        kind: 'INTEREST',
        amount: 103,
        bookingDay: 6,
        valueDay: 6,
      });
      expect(day6?.closing).toBe(46_603);
      expect(engine.ledger.entries.filter((e) => e.kind === 'INTEREST')).toHaveLength(1);
    }),
  );

  it.effect('the late E10 instalments earn 0.008 BHD: ACC-002 closes at 10.008', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      yield* engine.run([
        reverse('E9', 6, 'E7', 2), // rejected (no E7 here): only moves the clock to Day 6
        {
          _tag: 'Credit',
          id: 'E10',
          day: 5,
          account: 'ACC-002',
          currency: 'BHD',
          amount: '10.000',
          valueDay: 5,
          instalments: 3,
        },
      ]);
      const day6 = engine.reports.at(-1)?.accounts[1];
      expect(interestSummary(day6?.interest ?? [])).toEqual([
        ['ADJUSTMENT', 5, 4], // Day 5 restated from 0 to 10.000 -> 0.004
        ['ACCRUAL', 6, 4],
      ]);
      expect(day6?.capitalized?.amount).toBe(8);
      expect(day6?.closing).toBe(10_008);
    }),
  );
});

describe('Engine: restatements', () => {
  it.effect('Day 5 shows how E7 and its fees rewrote Days 2-4', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      for (const e of throughE8) yield* Effect.result(engine.submit(e));
      expect(engine.closeDay().accounts[0]?.restated).toEqual([
        { valueDay: 2, before: 25_000, after: -39_500, beforeFees: -37_000 }, // criterion 1's -370.00
        { valueDay: 3, before: 65_000, after: 500, beforeFees: 3_000 }, // Day 2's fee carried in
        { valueDay: 4, before: 46_500, after: -20_500, beforeFees: -15_500 }, // two fees by Day 4
      ]);
    }),
  );

  it.effect('Day 6 shows E9 and the fee refunds putting them back', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      yield* engine.run([...throughE8, reverse('E9', 6, 'E7', 2)]);
      expect(engine.reports.at(-1)?.accounts[0]?.restated).toEqual([
        { valueDay: 2, before: -39_500, after: 25_000, beforeFees: 25_000 }, // fees refunded
        { valueDay: 3, before: 500, after: 65_000, beforeFees: 65_000 },
        { valueDay: 4, before: -20_500, after: 46_500, beforeFees: 46_500 },
        { valueDay: 5, before: -23_000, after: 46_500, beforeFees: 46_500 },
      ]);
    }),
  );

  it.effect('no restatement is reported when nothing back-valued arrived', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      yield* engine.run(throughE8.slice(0, 6));
      expect(engine.reports.slice(0, 4).flatMap((r) => r.accounts[0]?.restated ?? [])).toEqual([]);
    }),
  );
});

describe('Engine: back-valuation control', () => {
  const enforcing: EngineConfig = {
    ...config,
    backValueControl: { backValueDays: 1, beyondLimit: 'error' },
  };

  it.effect(
    'error: beyond the limit without a second approval, rejected; the value date is never moved',
    () =>
      Effect.gen(function* () {
        const engine = new Engine(enforcing);
        yield* engine.submit(credit('C1', 1, '100.00'));
        const error = yield* Effect.flip(engine.submit(debit('D1', 4, '40.00', 2)));
        expect(error).toMatchObject({
          _tag: 'BackValueBeyondLimit',
          valueDay: 2,
          bookingDay: 4,
          backValueDays: 1,
        });
        expect(engine.ledger.find('D1')).toBeUndefined();
      }),
  );

  it.effect(
    'error: within the limit, or with a second approval, it is posted on its own value day',
    () =>
      Effect.gen(function* () {
        const engine = new Engine(enforcing);
        yield* engine.submit(credit('C1', 1, '100.00'));
        yield* engine.submit(debit('D1', 4, '10.00', 3)); // 1 day back: within the limit
        yield* engine.submit({
          ...debit('D2', 4, '20.00', 2),
          approval: { approvedBy: 'ops-checker-7', reason: 'BANK_ERROR' },
        });
        expect(engine.ledger.find('D1')?.valueDay).toBe(3);
        expect(engine.ledger.find('D2')?.valueDay).toBe(2);
        const report = engine.closeDay();
        expect(
          report.backValued.map((x) => [x.event.id, x.beyondLimit, x.approval?.reason]),
        ).toEqual([
          ['D1', false, undefined],
          ['D2', true, 'BANK_ERROR'],
        ]);
      }),
  );

  it.effect('override posts and flags; ignore posts and does not check', () =>
    Effect.gen(function* () {
      for (const [beyondLimit, checked] of [
        ['override', true],
        ['ignore', false],
      ] as const) {
        const engine = new Engine({
          ...config,
          backValueControl: { backValueDays: 1, beyondLimit },
        });
        yield* engine.submit(credit('C1', 1, '100.00'));
        yield* engine.submit(debit('D1', 4, '40.00', 2)); // 2 days back, no approval
        expect(engine.ledger.find('D1')?.valueDay).toBe(2); // never moved
        const [flag] = engine.closeDay().backValued;
        // Beyond the limit either way; only 'override' checks it.
        expect(flag).toMatchObject({ beyondLimit: true, checked });
        const line = formatDay(engine.reports.at(-1)!, config.accounts);
        expect(line).toContain(
          checked
            ? 'beyond limit: OVERRIDE, NO SECOND APPROVAL (flagged)'
            : 'beyond limit: NOT CHECKED (ignore)',
        );
      }
    }),
  );

  it.effect(
    "a decision made before the entry's value day is not listed, even if the amount would flip it",
    () =>
      Effect.gen(function* () {
        const engine = new Engine({
          ...config,
          backValueControl: { backValueDays: 0, beyondLimit: 'override' },
        });
        yield* engine.submit(credit('C1', 1, '100.00'));
        yield* engine.submit(authorize('A1', 1, 'Auth-1', '95.00')); // Day 1: 5.00 left
        yield* engine.submit(authorize('A2', 2, 'Auth-2', '1.00')); // Day 2: 4.00 left
        // Day 3: a 10.00 debit value-dated Day 2. On amount alone it would flip both,
        // but it counts from Day 2, so a Day 1 decision could never have seen it.
        yield* engine.submit(debit('D1', 3, '10.00', 2));
        const report = engine.closeDay();
        expect(report.backValued[0]?.decisions.map((d) => d.authId)).toEqual(['Auth-2']);
      }),
  );

  it.effect('a decision made after the back-valued entry, the same day, is not on its report', () =>
    Effect.gen(function* () {
      const engine = new Engine({
        ...config,
        backValueControl: { backValueDays: 0, beyondLimit: 'override' },
      });
      yield* engine.submit(credit('C1', 3, '1000.00'));
      yield* engine.submit(debit('D1', 3, '300.00', 1)); // back-valued: reported now
      // Decided knowing D1 (700.00 available, 200.00 left). Counting D1 again would
      // wrongly call it a flip (200.00 - 300.00 < 0).
      yield* engine.submit(authorize('A1', 3, 'Auth-1', '500.00'));
      expect(engine.closeDay().backValued[0]?.decisions).toEqual([]);
    }),
  );

  it.effect('override: a decision the back-valued entry would flip is listed, others are not', () =>
    Effect.gen(function* () {
      const engine = new Engine({
        ...config,
        backValueControl: { backValueDays: 0, beyondLimit: 'override' },
      });
      yield* engine.submit(credit('C1', 1, '100.00'));
      yield* engine.submit(authorize('A1', 2, 'Auth-1', '80.00')); // approved, 20.00 left
      yield* engine.submit(authorize('A2', 2, 'Auth-2', '10.00')); // approved, 10.00 left
      // Day 3: a 15.00 debit back-valued to Day 2. Auth-2 (10.00 left) would flip; Auth-1 (20.00 left
      // when decided) would not.
      yield* engine.submit(debit('D1', 3, '15.00', 2));
      const report = engine.closeDay();
      expect(report.backValued[0]?.decisions).toEqual([
        {
          authId: 'Auth-2',
          decidedDay: 2,
          approved: true,
          availableAfter: 1_000,
          availableWith: -500,
        },
      ]);
    }),
  );
});

describe('Engine: hold expiry', () => {
  const expiring: EngineConfig = { ...config, holdExpiryDays: 2 };

  it.effect('an unsettled hold expires at the close of decided day + N and is released', () =>
    Effect.gen(function* () {
      const engine = new Engine(expiring);
      yield* engine.submit(credit('C1', 1, '500.00'));
      yield* engine.submit(authorize('A1', 2, 'Auth-1', '200.00'));
      engine.closeDay(); // Day 2: hold active
      const day3 = engine.closeDay();
      expect(day3.accounts[0]?.available).toBe(30_000); // still held through Day 3
      const day4 = engine.closeDay(); // 2 + 2 = Day 4: expires at this close
      expect(engine.authorizations.get('Auth-1')).toMatchObject({
        status: 'EXPIRED',
        expiredDay: 4,
      });
      expect(day4.accounts[0]?.activeHolds).toBe(0);
      expect(day4.accounts[0]?.available).toBe(50_000);
    }),
  );

  it.effect('a settlement before expiry is ordinary; the expiry then does nothing', () =>
    Effect.gen(function* () {
      const engine = new Engine(expiring);
      yield* engine.submit(credit('C1', 1, '500.00'));
      yield* engine.submit(authorize('A1', 2, 'Auth-1', '200.00'));
      yield* engine.submit(settle('S1', 3, 'Auth-1', '150.00'));
      engine.closeDay();
      engine.closeDay();
      expect(engine.authorizations.get('Auth-1')).toMatchObject({
        status: 'SETTLED',
        released: 5_000,
      });
      expect(engine.authorizations.get('Auth-1')).toMatchObject({ latePresentment: false });
    }),
  );

  it.effect(
    'a late presentment after expiry is posted and flagged, and no hold is released twice',
    () =>
      Effect.gen(function* () {
        const engine = new Engine(expiring);
        yield* engine.submit(credit('C1', 1, '500.00'));
        yield* engine.submit(authorize('A1', 2, 'Auth-1', '200.00'));
        const outcome = yield* engine.submit(settle('S1', 5, 'Auth-1', '150.00')); // expired on Day 4
        expect(outcome.status).toBe('SETTLED');
        expect(engine.ledger.find('S1')?.amount).toBe(-15_000);
        expect(engine.authorizations.get('Auth-1')).toMatchObject({
          status: 'SETTLED',
          latePresentment: true,
          expiredDay: 4,
          released: 0,
        });
        expect(engine.authorizations.activeHolds('ACC-001')).toBe(0); // not -200.00
        expect(engine.available('ACC-001')).toBe(35_000);
      }),
  );

  it.effect('a late presentment larger than the expired hold is still refused', () =>
    Effect.gen(function* () {
      const engine = new Engine(expiring);
      yield* engine.submit(credit('C1', 1, '500.00'));
      yield* engine.submit(authorize('A1', 2, 'Auth-1', '200.00'));
      const error = yield* Effect.flip(engine.submit(settle('S1', 5, 'Auth-1', '250.00')));
      expect(error._tag).toBe('SettlementExceedsHold');
    }),
  );
});

describe('Engine: idempotency', () => {
  it.effect('a resend of the same event returns the original outcome and posts nothing', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      yield* engine.submit(credit('C1', 1, '100.00'));
      yield* engine.submit(debit('D1', 2, '30.00'));
      const again = yield* engine.submit(credit('C1', 1, '100.00')); // retried on Day 2
      expect(again).toMatchObject({ status: 'BOOKED', duplicateOf: 1, entries: [] });
      expect(engine.ledger.entries).toHaveLength(2);
      expect(engine.ledger.balance('ACC-001', { valueDay: 2 })).toBe(7_000);
    }),
  );

  it.effect('a resend of a rejected event gets the same rejection, not a second error', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      yield* engine.submit(credit('C1', 1, '100.00'));
      const first = yield* Effect.flip(engine.submit(settle('S1', 1, 'Auth-Z', '10.00')));
      const again = yield* Effect.flip(engine.submit(settle('S1', 1, 'Auth-Z', '10.00')));
      expect(again).toEqual(first);
      const day1 = engine.closeDay();
      expect(day1.errors).toHaveLength(1);
      expect(day1.events.map((o) => [o.event.id, o.status, o.duplicateOf])).toEqual([
        ['C1', 'BOOKED', undefined],
        ['S1', 'REJECTED', undefined],
        ['S1', 'REJECTED', 1],
      ]);
    }),
  );

  it.effect('a different event under a used id is rejected; the original stands', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      yield* engine.submit(credit('C1', 1, '100.00'));
      const error = yield* Effect.flip(engine.submit(credit('C1', 1, '999.00')));
      expect(error).toMatchObject({ _tag: 'DuplicateEventId', eventId: 'C1', firstDay: 1 });
      expect(engine.ledger.balance('ACC-001', { valueDay: 1 })).toBe(10_000);
      // The original is still what a true resend is compared with.
      const again = yield* engine.submit(credit('C1', 1, '100.00'));
      expect(again.duplicateOf).toBe(1);
    }),
  );

  it.effect('an authorization id reused under a new event id is rejected, not a crash', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      yield* engine.submit(credit('C1', 1, '100.00'));
      yield* engine.submit(authorize('A1', 1, 'Auth-1', '10.00'));
      const error = yield* Effect.flip(engine.submit(authorize('A2', 1, 'Auth-1', '20.00')));
      expect(error).toMatchObject({
        _tag: 'AuthorizationIdReused',
        authId: 'Auth-1',
        eventId: 'A2',
      });
      expect(engine.authorizations.activeHolds('ACC-001')).toBe(1_000);
    }),
  );

  it.effect('an event id that clashes with an instalment entry id is rejected, not a crash', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      yield* engine.submit({ ...credit('C1', 1, '30.00'), instalments: 3 }); // C1-1, C1-2, C1-3
      const error = yield* Effect.flip(engine.submit(credit('C1-2', 1, '5.00')));
      expect(error._tag).toBe('DuplicateEventId');
      expect(engine.ledger.balance('ACC-001', { valueDay: 1 })).toBe(3_000);
    }),
  );
});

describe('Engine: idempotency cut', () => {
  const cut: EngineConfig = { ...config, idempotencyRetentionDays: 1 };

  it.effect('an event dated before the cut is refused as too old; at the cut it is accepted', () =>
    Effect.gen(function* () {
      const engine = new Engine(cut);
      yield* engine.submit(credit('C1', 3, '100.00')); // processing Day 3: the cut is Day 2
      const old = yield* Effect.flip(engine.submit(credit('C0', 1, '50.00', 1)));
      expect(old).toMatchObject({ _tag: 'EventTooOld', day: 1, cutDay: 2 });
      const atCut = yield* engine.submit(credit('C2', 2, '10.00', 2));
      expect(atCut).toMatchObject({ status: 'BOOKED', late: true });
      expect(engine.ledger.find('C0')).toBeUndefined();
    }),
  );

  it.effect(
    'a resend dated before the cut is "too old", the same as if its id were forgotten',
    () =>
      Effect.gen(function* () {
        const engine = new Engine(cut);
        yield* engine.submit(credit('C1', 1, '100.00'));
        yield* engine.submit(credit('C2', 3, '1.00'));
        // C1 is remembered, but it is dated before the cut, so the cut answers first.
        const error = yield* Effect.flip(engine.submit(credit('C1', 1, '100.00')));
        expect(error._tag).toBe('EventTooOld');
        expect(engine.ledger.balance('ACC-001', { valueDay: 3 })).toBe(10_100);
      }),
  );
});

describe('Engine: event amounts must be positive and unsigned', () => {
  const bad = ['-100.00', '+100.00', '0.00', '0'];

  it.effect('credits, debits, authorizations and settlements refuse signed or zero amounts', () =>
    Effect.gen(function* () {
      for (const amount of bad) {
        const engine = new Engine(config);
        yield* engine.submit(credit('C0', 1, '500.00'));
        yield* engine.submit(authorize('A0', 1, 'Auth-0', '100.00'));
        for (const event of [
          credit('C1', 1, amount),
          debit('D1', 1, amount),
          authorize('A1', 1, 'Auth-1', amount),
          settle('S1', 1, 'Auth-0', amount),
        ]) {
          const error = yield* Effect.flip(engine.submit(event));
          expect([event.id, amount, error._tag]).toEqual([event.id, amount, 'InvalidAmount']);
        }
        // Nothing moved: one credit, one hold, as before.
        expect(engine.ledger.entries).toHaveLength(1);
        expect(engine.available('ACC-001')).toBe(40_000);
      }
    }),
  );

  it.effect('instalments must be a whole number from 1 up to the amount in minor units', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      for (const instalments of [0, -1, 1.5]) {
        const error = yield* Effect.flip(
          engine.submit({ ...credit(`C${instalments}`, 1, '30.00'), instalments }),
        );
        expect(error._tag).toBe('InvalidAmount');
      }
      expect(engine.ledger.entries).toHaveLength(0);
    }),
  );

  it.effect('a split that would leave a zero part is refused before any part is written', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      const error = yield* Effect.flip(
        engine.submit({
          _tag: 'Credit',
          id: 'B1',
          day: 1,
          account: 'ACC-002',
          currency: 'BHD',
          amount: '0.002',
          valueDay: 1,
          instalments: 3,
        }),
      );
      expect(error).toMatchObject({ _tag: 'InvalidAmount', text: '0.002' });
      expect(engine.ledger.entries).toHaveLength(0); // not B1-1 and B1-2 with B1-3 missing
    }),
  );
});

describe('Engine: event dates and ids are validated before anything else', () => {
  it.effect('days and value days must be whole days inside the window', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      const cases: ReadonlyArray<readonly [Event, 'day' | 'valueDay']> = [
        [credit('D0', 0, '1.00', 0), 'day'],
        [credit('D7', 7, '1.00', 1), 'day'],
        [credit('DF', 1.5, '1.00', 1), 'day'],
        [credit('DN', Number.NaN, '1.00', 1), 'day'],
        [credit('V0', 1, '1.00', 0), 'valueDay'],
        [credit('VM', 1, '1.00', -1), 'valueDay'],
        [credit('VF', 2, '1.00', 1.5), 'valueDay'],
      ];
      for (const [event, field] of cases) {
        const error = yield* Effect.flip(engine.submit(event));
        expect(error).toMatchObject({ _tag: 'OutsideWindow', eventId: event.id, field });
      }
      expect(engine.ledger.entries).toHaveLength(0);
      expect(engine.day).toBe(1); // a bad day never closes days on its way
    }),
  );

  it.effect('event ids may not use the prefixes of entries the engine writes', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      for (const id of [
        'FEE:ACC-001:value-day-1:booked-day-1',
        'FEE-REVERSAL:x',
        'INTEREST:ACC-001:day-6',
      ]) {
        const error = yield* Effect.flip(engine.submit(credit(id, 1, '1.00')));
        expect(error._tag).toBe('ReservedEventId');
      }
      // The overdraft that would have collided with the first id now closes normally.
      yield* engine.submit(debit('D1', 1, '50.00'));
      expect(engine.closeDay().accounts[0]?.fees).toHaveLength(1);
    }),
  );

  it.effect(
    'after the last close an event is refused as WindowClosed, outside any day report',
    () =>
      Effect.gen(function* () {
        const engine = new Engine(config);
        const reports = yield* engine.run([credit('C1', 1, '1.00')]);
        const error = yield* Effect.flip(engine.submit(credit('C2', 6, '1.00')));
        expect(error).toMatchObject({ _tag: 'WindowClosed', eventId: 'C2' });
        expect(engine.reports).toHaveLength(reports.length);
        expect(engine.reports.at(-1)?.errors).toEqual([]);
      }),
  );
});

describe('Engine: rules that must not depend on timing or ids', () => {
  it.effect(
    "a value day after the event's own day is refused even when the event arrives late",
    () =>
      Effect.gen(function* () {
        const engine = new Engine(config);
        yield* engine.submit(credit('C1', 4, '10.00')); // now on Day 4
        const error = yield* Effect.flip(engine.submit(credit('L1', 2, '5.00', 4))); // Day 2 event, value Day 4
        expect(error).toMatchObject({ _tag: 'ValueDateInFuture', valueDay: 4, bookingDay: 2 });
        expect(engine.ledger.find('L1')).toBeUndefined();
      }),
  );

  it.effect(
    'a back-valued entry refused for want of approval goes through once approved, same id',
    () =>
      Effect.gen(function* () {
        const engine = new Engine({
          ...config,
          backValueControl: { backValueDays: 0, beyondLimit: 'error' },
        });
        yield* engine.submit(credit('C1', 1, '100.00'));
        const refused = yield* Effect.flip(engine.submit(debit('D1', 3, '10.00', 1)));
        expect(refused._tag).toBe('BackValueBeyondLimit');
        const approved = yield* engine.submit({
          ...debit('D1', 3, '10.00', 1),
          approval: { approvedBy: 'ops-checker-7', reason: 'OPERATIONAL_CORRECTION' },
        });
        expect(approved.status).toBe('BOOKED');
        expect(engine.ledger.find('D1')?.valueDay).toBe(1);
      }),
  );

  it.effect('a settlement may not be value-dated before its authorization was decided', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      yield* engine.submit(credit('C1', 1, '100.00'));
      yield* engine.submit(authorize('A1', 3, 'Auth-1', '50.00')); // decided on Day 3
      const early = yield* Effect.flip(
        engine.submit({ ...settle('S1', 3, 'Auth-1', '40.00'), valueDay: 1 }),
      );
      expect(early).toMatchObject({
        _tag: 'SettlementBeforeAuthorization',
        valueDay: 1,
        decidedDay: 3,
      });
      expect(engine.authorizations.activeHolds('ACC-001')).toBe(5_000); // still held
      const onTime = yield* engine.submit(settle('S2', 3, 'Auth-1', '40.00'));
      expect(onTime.status).toBe('SETTLED');
    }),
  );
});

describe('Engine: very large amounts', () => {
  it.effect(
    'an amount above the single-event ceiling is refused, not left to crash the close',
    () =>
      Effect.gen(function* () {
        const engine = new Engine(config);
        const error = yield* Effect.flip(engine.submit(credit('C1', 1, '30000000000000.00')));
        expect(error).toMatchObject({
          _tag: 'InvalidAmount',
          reason: 'larger than any single event accepted',
        });
      }),
  );

  it.effect('the largest accepted amounts still close and capitalize exactly', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      // Ten credits of AED 100 billion: 10^14 fils, so balance × 4 passes 2^53.
      const reports = yield* engine.run(
        Array.from({ length: 10 }, (_, i) => credit(`C${i}`, 1, '100000000000.00')),
      );
      // 10^14 × 4 / 10^4 = 4 × 10^10 fils a day, six days.
      expect(reports.at(-1)?.accounts[0]?.capitalized?.amount).toBe(6 * 40_000_000_000);
    }),
  );
});

describe('Engine: configuration', () => {
  it('refuses a configuration that would corrupt the books, before any event', () => {
    const bad: ReadonlyArray<EngineConfig> = [
      { ...config, accounts: [] },
      { ...config, accounts: [config.accounts[0]!, config.accounts[0]!] }, // would close twice a day
      { ...config, overdraftFee: { AED: -2_500 } }, // a "fee" booked as a credit
      { ...config, overdraftFee: { AED: 12.5 } },
      { ...config, dailyInterest: { numerator: 4, denominator: 0 } },
      { ...config, dailyInterest: { numerator: 2, denominator: 1 } },
      { ...config, lastDay: 0 },
      { ...config, holdExpiryDays: -1 },
      { ...config, idempotencyRetentionDays: 1.5 },
      { ...config, backValueControl: { backValueDays: -1, beyondLimit: 'error' } },
    ];
    for (const c of bad) expect(() => new Engine(c)).toThrow(RangeError);
    expect(() => new Engine(config)).not.toThrow();
  });
});

describe('Engine: odd ids and misplaced approvals', () => {
  it.effect('an empty id, or the day-close source name as an id, is refused', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      expect((yield* Effect.flip(engine.submit(credit('', 1, '1.00'))))._tag).toBe(
        'MalformedEvent',
      );
      expect((yield* Effect.flip(engine.submit(credit('day-close', 1, '1.00'))))._tag).toBe(
        'ReservedEventId',
      );
      expect(engine.ledger.entries).toHaveLength(0);
    }),
  );

  it.effect('a reversal naming "day-close" finds nothing, rather than the day\'s fee entries', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      yield* engine.submit(debit('D1', 1, '10.00'));
      engine.closeDay(); // books a fee with source "day-close"
      const error = yield* Effect.flip(engine.submit(reverse('R1', 2, 'day-close', 2)));
      expect(error).toMatchObject({ _tag: 'ReversalTargetInvalid', target: 'day-close' });
      expect(error).toMatchObject({ reason: 'no such entry or split event on this account' });
    }),
  );

  it.effect('an approval on an authorization is refused: it posts no entry to approve', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      yield* engine.submit(credit('C1', 1, '100.00'));
      const error = yield* Effect.flip(
        engine.submit({
          ...authorize('A1', 1, 'Auth-1', '10.00'),
          approval: { approvedBy: 'ops-checker-7', reason: 'BANK_ERROR' },
        }),
      );
      expect(error._tag).toBe('MalformedEvent');
      expect(engine.authorizations.get('Auth-1')).toBeUndefined();
    }),
  );
});

describe('Engine: an approval must vouch for something', () => {
  it.effect('a blank approver or an unknown reason is refused, even under the error mode', () =>
    Effect.gen(function* () {
      const engine = new Engine({
        ...config,
        backValueControl: { backValueDays: 0, beyondLimit: 'error' },
      });
      yield* engine.submit(credit('C1', 1, '100.00'));
      for (const approval of [
        { approvedBy: '', reason: 'BANK_ERROR' },
        { approvedBy: '   ', reason: 'BANK_ERROR' },
        { approvedBy: 'ops-checker-7', reason: 'NOPE' },
      ]) {
        // Built from untyped JSON, as a malformed message from outside would be.
        const event: Event = JSON.parse(
          JSON.stringify({ ...debit('D1', 3, '10.00', 1), approval }),
        );
        const error = yield* Effect.flip(engine.submit(event));
        expect(error._tag).toBe('MalformedEvent');
      }
      expect(engine.ledger.find('D1')).toBeUndefined();
    }),
  );
});

describe('Engine: resends, instalment limits and a frozen config', () => {
  it.effect('"instalments: 1", or a key set to undefined, is the same event when resent', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      yield* engine.submit(credit('C1', 1, '10.00'));
      const one = yield* engine.submit({ ...credit('C1', 1, '10.00'), instalments: 1 });
      expect(one.duplicateOf).toBe(1);
      // An untyped sender can set the key to undefined; typed code can't write that.
      const withUndefined = credit('C1', 1, '10.00');
      Object.defineProperty(withUndefined, 'instalments', { value: undefined, enumerable: true });
      const undef = yield* engine.submit(withUndefined);
      expect(undef.duplicateOf).toBe(1);
    }),
  );

  it.effect('more than 12 instalments is refused', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      const error = yield* Effect.flip(
        engine.submit({ ...credit('C1', 1, '2000.00'), instalments: 200_000 }),
      );
      expect(error).toMatchObject({ _tag: 'InvalidAmount', reason: 'more than 12 instalments' });
      yield* engine.submit({ ...credit('C2', 1, '12.00'), instalments: 12 });
      expect(engine.ledger.entries).toHaveLength(12);
    }),
  );

  it("changing the caller's config after construction changes nothing in the engine", () => {
    const accounts = [...config.accounts];
    const mine: EngineConfig = { ...config, accounts };
    const engine = new Engine(mine);
    accounts.push({ id: 'ACC-003', currency: 'AED' });
    expect(engine.config.accounts.map((a) => a.id)).toEqual(['ACC-001', 'ACC-002']);
    expect(Object.isFrozen(engine.config)).toBe(true);
  });
});

describe('Engine: whitespace and resent late events', () => {
  it.effect('ids and amounts with surrounding spaces are refused', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      expect((yield* Effect.flip(engine.submit(credit(' E1', 1, '1.00'))))._tag).toBe(
        'MalformedEvent',
      );
      expect((yield* Effect.flip(engine.submit(credit('E1', 1, ' 1.00 '))))._tag).toBe(
        'InvalidAmount',
      );
      expect(engine.ledger.entries).toHaveLength(0);
    }),
  );

  it.effect('a resend of a late event is reported late too', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      yield* engine.submit(credit('C1', 3, '1.00'));
      const first = yield* engine.submit(credit('L1', 2, '1.00')); // Day 2 event on Day 3
      const again = yield* engine.submit(credit('L1', 2, '1.00'));
      expect([first.late, again.late, again.duplicateOf]).toEqual([true, true, 3]);
    }),
  );
});

import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { Engine, type EngineConfig } from '../src/engine.ts';
import type { Event } from '../src/events.ts';

const config: EngineConfig = {
  accounts: [
    { id: 'ACC-001', currency: 'AED' },
    { id: 'ACC-002', currency: 'BHD' },
  ],
  lastDay: 6,
};

const credit = (id: string, day: number, amount: string, valueDay = day): Event => ({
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
      expect(reports.map((r) => r.accounts[0]?.closing)).toEqual([
        25_000, 25_000, 65_000, 65_000, 65_000, 65_000,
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

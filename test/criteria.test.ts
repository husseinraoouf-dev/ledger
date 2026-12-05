// One test per acceptance criterion in the spec. Each test name carries the
// verdict: ACCEPTED criteria are asserted as written; REFUSED criteria assert
// what the ledger actually does instead. Reasons are in REJECTED.md.

import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { Engine } from '../src/engine.ts';
import { divRoundHalfUp } from '../src/money.ts';
import { config, events } from '../src/stream.ts';

const ACC = 'ACC-001';
const byId = (id: string) => {
  const event = events.find((e) => e.id === id);
  if (event === undefined) throw new Error(`no event ${id} in the stream`);
  return event;
};

/** Submit stream events by id, in the order given. Rejections stay recorded on the day. */
const feed = (engine: Engine, ids: ReadonlyArray<string>) =>
  Effect.forEach(ids, (id) => Effect.result(engine.submit(byId(id))), { discard: true });

describe('Acceptance criteria', () => {
  it.effect('1 ACCEPTED: Day 2 closing, at end of Day 5 before any fee, is AED -370.00', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      yield* feed(engine, ['E1', 'E2', 'E3', 'E4', 'E5', 'E6', 'E7', 'E8']);
      // Day 5 is still open: no fee has been assessed yet.
      expect(engine.day).toBe(5);
      expect(engine.ledger.entries.some((e) => e.kind === 'FEE')).toBe(false);
      expect(engine.ledger.balance(ACC, { valueDay: 2 })).toBe(-37_000);
      // The printed Day 5 report shows the same number, once its fees are booked.
      const day5 = engine.closeDay();
      expect(day5.accounts[0]?.restated.find((r) => r.valueDay === 2)).toMatchObject({
        after: -39_500,
        beforeFees: -37_000,
      });
    }),
  );

  it.effect('2 REFUSED: E7 causes three overdraft fees (value Days 2, 4, 5), not exactly one', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      yield* feed(engine, ['E1', 'E2', 'E3', 'E4', 'E5', 'E6', 'E7', 'E8']);
      const day5 = engine.closeDay();
      expect(day5.accounts[0]?.fees.map((f) => f.valueDay)).toEqual([2, 4, 5]);
    }),
  );

  it.effect('3 ACCEPTED: the Day 4 settlement of Auth-A is accepted', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      yield* feed(engine, ['E1', 'E2', 'E3', 'E4']);
      const outcome = yield* engine.submit(byId('E5'));
      expect(outcome.status).toBe('SETTLED');
      expect(engine.ledger.find('E5')).toMatchObject({ amount: -18_500, valueDay: 4 });
    }),
  );

  it.effect(
    '4 ACCEPTED: a settlement for an unknown authorization is rejected; no money leaves',
    () =>
      Effect.gen(function* () {
        const engine = new Engine(config);
        yield* feed(engine, ['E1', 'E2', 'E3', 'E4', 'E5']);
        const before = engine.ledger.balance(ACC, { valueDay: 4 });
        const error = yield* Effect.flip(engine.submit(byId('E6')));
        expect(error._tag).toBe('UnknownAuthorization');
        expect(engine.ledger.balance(ACC, { valueDay: 4 })).toBe(before);
        expect(engine.ledger.entries.some((e) => e.source === 'E6')).toBe(false);
      }),
  );

  it.effect(
    '5 ACCEPTED, but its premise never holds: Auth-B is declined, so it places no hold',
    () =>
      Effect.gen(function* () {
        const engine = new Engine(config);
        yield* feed(engine, ['E1', 'E2']);
        // The rule itself, shown with Auth-A: a hold cuts available, not ledger.
        yield* engine.submit(byId('E3'));
        expect(engine.ledger.balance(ACC, { valueDay: 2 })).toBe(25_000);
        expect(engine.available(ACC)).toBe(5_000);
        // The premise: Auth-B is never approved in this stream.
        yield* feed(engine, ['E4', 'E5', 'E6', 'E7']);
        const outcome = yield* engine.submit(byId('E8'));
        expect(outcome.status).toBe('DECLINED');
        expect(engine.authorizations.activeHolds(ACC)).toBe(0);
      }),
  );

  it.effect('6 REFUSED: after E9 the balances net back, but the record and Auth-B do not', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      yield* engine.run(events);
      // What does come back: every day's balance, and fees net to zero (by our refund policy).
      for (const [day, closing] of [
        [2, 25_000],
        [3, 65_000],
        [4, 46_500],
        [5, 46_500],
      ] as const) {
        expect(engine.ledger.balance(ACC, { valueDay: day })).toBe(closing);
        expect(engine.ledger.netFees(ACC, day)).toBe(0);
      }
      // What does not: append-only keeps E7, its reversal, the three fees and their
      // three refunds on record. Counted exactly, not just "contains".
      const kinds = engine.ledger.forAccount(ACC).map((e) => e.kind);
      const count = (kind: string) => kinds.filter((k) => k === kind).length;
      expect(engine.ledger.find('E7')?.kind).toBe('DEBIT');
      expect(engine.ledger.reversalOf('E7')?.id).toBe('E9');
      expect([count('FEE'), count('FEE_REVERSAL')]).toEqual([3, 3]);
      // ...and Auth-B, declined because of E7, stays declined.
      expect(engine.authorizations.get('Auth-B')?.status).toBe('DECLINED');
    }),
  );

  it.effect('7 REFUSED: the three BHD instalments are 3.334 + 3.333 + 3.333, not 3.334 each', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      yield* engine.run(events);
      const parts = engine.ledger.entries.filter((e) => e.source === 'E10').map((e) => e.amount);
      expect(parts).toEqual([3_334, 3_333, 3_333]);
      expect(parts.reduce((a, b) => a + b, 0)).toBe(10_000); // 3 x 3.334 would be 10.002
    }),
  );

  it.effect('8 REFUSED: no interest remainder can exist, so none is discarded', () =>
    Effect.gen(function* () {
      const engine = new Engine(config);
      yield* engine.run(events);
      for (const [account, expected] of [
        ['ACC-001', 103],
        ['ACC-002', 8],
      ] as const) {
        // Recompute independently of the engine's journal: each day's rounded
        // interest on the final balance (the credit itself left out of Day 6).
        let accruals = 0;
        for (let d = 1; d <= 6; d++) {
          const closing = engine.ledger.balance(account, {
            valueDay: d,
            exclude: (e) => e.kind === 'INTEREST',
          });
          if (closing > 0) accruals += divRoundHalfUp(closing * 4, 10_000);
        }
        const credited = engine.ledger.find(`INTEREST:${account}:day-6`)?.amount;
        expect(accruals).toBe(expected);
        expect(credited).toBe(accruals); // nothing left over to discard
      }
    }),
  );
});

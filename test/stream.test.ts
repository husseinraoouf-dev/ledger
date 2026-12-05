// End-to-end: replay the spec's stream and check every day's headline
// numbers against the hand calculation.

import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { type DayReport, Engine } from '../src/engine.ts';
import { config, events } from '../src/stream.ts';

const replay = (): Effect.Effect<ReadonlyArray<DayReport>> => new Engine(config).run(events);

describe('Full stream replay', () => {
  it.effect('ACC-001 closing balance per day, as known at the end of that day', () =>
    Effect.gen(function* () {
      const reports = yield* replay();
      expect(reports.map((r) => r.accounts[0]?.closing)).toEqual([
        25_000, // Day 1: 1200 - 950
        25_000, // Day 2: Auth-A hold doesn't touch the ledger
        65_000, // Day 3: +400
        46_500, // Day 4: Auth-A settles 185; Auth-Z rejected
        -23_000, // Day 5: E7 (-620 value Day 2) plus fees for Days 2, 4 and 5
        46_603, // Day 6: E9, three fee refunds, 1.03 interest capitalized
      ]);
    }),
  );

  it.effect('ACC-002 closing balance per day: E10 arrives late, on Day 6', () =>
    Effect.gen(function* () {
      const reports = yield* replay();
      expect(reports.map((r) => r.accounts[1]?.closing)).toEqual([0, 0, 0, 0, 0, 10_008]);
      const e10 = reports[5]?.events.find((o) => o.event.id === 'E10');
      expect(e10).toMatchObject({ status: 'BOOKED', late: true });
    }),
  );

  it.effect('event outcomes per day', () =>
    Effect.gen(function* () {
      const reports = yield* replay();
      expect(reports.map((r) => r.events.map((o) => `${o.event.id}:${o.status}`))).toEqual([
        ['E1:BOOKED', 'E2:BOOKED'],
        ['E3:APPROVED'],
        ['E4:BOOKED'],
        ['E5:SETTLED', 'E6:REJECTED'],
        ['E7:BOOKED', 'E8:DECLINED'],
        ['E9:REVERSED', 'E10:BOOKED'],
      ]);
    }),
  );

  it.effect('the only error in the window is the Auth-Z settlement', () =>
    Effect.gen(function* () {
      const reports = yield* replay();
      expect(reports.flatMap((r) => r.errors.map((e) => [r.day, e.eventId, e.error._tag]))).toEqual(
        [[4, 'E6', 'UnknownAuthorization']],
      );
    }),
  );

  it.effect(
    'the back-valuation report flags E7, E9 and E10 and the decisions they would flip',
    () =>
      Effect.gen(function* () {
        const reports = yield* replay();
        const flagged = reports.map((r) =>
          r.backValued.map((x) => ({
            id: x.event.id,
            back: x.bookingDay - x.valueDay,
            approved: x.approval !== undefined,
            flips: x.decisions.map((d) => d.authId),
          })),
        );
        expect(flagged).toEqual([
          [],
          [],
          [],
          [],
          [{ id: 'E7', back: 3, approved: false, flips: ['Auth-A'] }], // 50.00 - 620.00 < 0
          [
            { id: 'E9', back: 4, approved: false, flips: ['Auth-B'] }, // -245.00 + 620.00 >= 0
            { id: 'E10', back: 1, approved: false, flips: [] },
          ],
        ]);
      }),
  );
});

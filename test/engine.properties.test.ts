// Property tests for the engine: rules that must hold for any valid stream,
// not just the spec's. Streams come from test/support/streams.ts.

import { describe, expect, it } from '@effect/vitest';
import { Effect, Result, Schema } from 'effect';
import { Engine } from '../src/engine.ts';
import type { Entry } from '../src/ledger.ts';
import { divRoundHalfUp, parse } from '../src/money.ts';
import { config as replayConfig } from '../src/stream.ts';
import { ACC, config, steps, toEvents } from './support/streams.ts';

const FEE = config.overdraftFee.AED ?? 0;
const RATE = config.dailyInterest;
const ACCOUNTS = ['ACC-001', 'ACC-002'] as const;
const days = [1, 2, 3, 4, 5, 6] as const;
/** Excludes nothing, but forces `balance` to sum the entries instead of using checkpoints. */
const excludeNothing = () => false;
const isInterest = (e: Entry) => e.kind === 'INTEREST';
const isFee = (e: Entry) => e.kind === 'FEE' || e.kind === 'FEE_REVERSAL';
const runs = { arbitrary: { runs: 300 } };

describe('Engine: properties over random streams', () => {
  it.effect.prop(
    'fees: at the end, each day has one net fee if and only if it closed negative without it',
    { s: steps() },
    ({ s }) =>
      Effect.gen(function* () {
        const engine = new Engine(config);
        yield* engine.run(toEvents(s));
        for (const account of ACCOUNTS) {
          // Only AED has a fee; a negative BHD day is reported, never charged.
          const fee = account === 'ACC-001' ? FEE : 0;
          for (const d of days) {
            const ownFee = (e: Entry) => isFee(e) && e.valueDay === d;
            const before = engine.ledger.balance(account, { valueDay: d, exclude: ownFee });
            const net = engine.ledger
              .forAccount(account)
              .filter(ownFee)
              .reduce((sum, e) => sum + e.amount, 0);
            expect({ account, day: d, net }).toEqual({
              account,
              day: d,
              net: before < 0 && fee > 0 ? -fee : 0, // not -0 when there is no fee
            });
          }
        }
      }),
    runs,
  );

  it.effect.prop(
    'interest: the capitalized credit is exactly the sum of rounded daily accruals on final balances',
    { s: steps() },
    ({ s }) =>
      Effect.gen(function* () {
        const engine = new Engine(config);
        yield* engine.run(toEvents(s));
        for (const account of ACCOUNTS) {
          let expected = 0;
          for (const d of days) {
            const closing = engine.ledger.balance(account, { valueDay: d, exclude: isInterest });
            if (closing > 0) expected += divRoundHalfUp(closing * RATE.numerator, RATE.denominator);
          }
          const credited = engine.ledger.forAccount(account).find((e) => e.kind === 'INTEREST');
          expect({ account, interest: credited?.amount ?? 0 }).toEqual({
            account,
            interest: expected,
          });
        }
      }),
    runs,
  );

  it.effect.prop(
    'checkpoints: every closing balance equals the sum of the entries, as of every booking day',
    { s: steps() },
    ({ s }) =>
      Effect.gen(function* () {
        const engine = new Engine(config);
        yield* engine.run(toEvents(s));
        for (const account of ACCOUNTS) {
          for (const d of days) {
            expect(engine.ledger.closing(account, d)).toBe(
              engine.ledger.balance(account, { valueDay: d, exclude: excludeNothing }),
            );
            const fees = engine.ledger
              .forAccount(account)
              .filter((e) => isFee(e) && e.valueDay === d)
              .reduce((sum, e) => sum + e.amount, 0);
            expect(engine.ledger.netFees(account, d)).toBe(fees);
          }
        }
      }),
    runs,
  );

  it.effect.prop(
    'append-only: every entry, once written, stays exactly as it was',
    { s: steps() },
    ({ s }) =>
      Effect.gen(function* () {
        const engine = new Engine(config);
        let seen: ReadonlyArray<Entry> = [];
        const unchanged = () => {
          const now = engine.ledger.entries;
          // Same objects, same order: nothing removed, replaced or reordered.
          expect(now.slice(0, seen.length)).toEqual(seen);
          seen.forEach((e, i) => expect(now[i]).toBe(e));
          expect(now.every((e) => Object.isFrozen(e))).toBe(true);
          seen = [...now];
        };
        for (const event of toEvents(s)) {
          yield* Effect.result(engine.submit(event));
          unchanged();
        }
        while (!engine.closed) {
          engine.closeDay();
          unchanged();
        }
      }),
    runs,
  );

  it.effect.prop(
    'authorizations: approved exactly when available minus the hold stays at or above zero',
    { s: steps() },
    ({ s }) =>
      Effect.gen(function* () {
        const engine = new Engine(config);
        for (const event of toEvents(s)) {
          if (event._tag === 'Authorization') {
            // Close any days in between first: closing books fees, which move available.
            while (engine.day < event.day) engine.closeDay();
            const available = engine.available(event.account);
            const hold = Result.getOrThrow(parse(event.amount, event.currency));
            const outcome = yield* engine.submit(event);
            expect(outcome.status).toBe(available - hold >= 0 ? 'APPROVED' : 'DECLINED');
          } else {
            yield* Effect.result(engine.submit(event));
          }
        }
      }),
    runs,
  );

  it.effect.prop(
    'settlements: never more than the hold, and holds add up to the open authorizations',
    { s: steps() },
    ({ s }) =>
      Effect.gen(function* () {
        const engine = new Engine(config);
        yield* engine.run(toEvents(s));
        const open = new Map<string, number>();
        for (const auth of engine.authorizations.all()) {
          if (auth.status === 'APPROVED')
            open.set(auth.account, (open.get(auth.account) ?? 0) + auth.held);
          if (auth.status === 'SETTLED') {
            expect(auth.settledAmount).toBeLessThanOrEqual(auth.held);
            expect(auth.released).toBe(auth.latePresentment ? 0 : auth.held - auth.settledAmount);
          }
        }
        for (const account of ACCOUNTS) {
          expect(engine.authorizations.activeHolds(account)).toBe(open.get(account) ?? 0);
        }
      }),
    runs,
  );
});

/** What should come back: every day's closing, every day's net fee, and the interest. */
const outcome = (engine: Engine) =>
  ACCOUNTS.flatMap((account) =>
    days.map((d) => ({
      account,
      day: d,
      closing: engine.ledger.balance(account, { valueDay: d }),
      netFee: engine.ledger.netFees(account, d),
      interest: engine.interest
        .filter((r) => r.account === account && r.forDay === d)
        .reduce((sum, r) => sum + r.amount, 0),
    })),
  );

describe('Engine: reversal property', () => {
  // Credits and debits only. With authorizations in the stream, a reversal can't
  // undo a decision already sent (test/failing/), so that part is left out here.
  const postingsOnly = steps({ kinds: ['Credit', 'Debit'] });

  it.effect.prop(
    'reversing any credit or debit on Day 6 ends as if it had never been booked',
    { s: postingsOnly, pick: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1_000 })) },
    ({ s, pick }) =>
      Effect.gen(function* () {
        const events = toEvents(s);
        if (events.length === 0) return;
        const target = events[pick % events.length];
        if (target === undefined) return;

        const real = new Engine(config);
        yield* real.run([
          ...events,
          {
            _tag: 'Reversal',
            id: 'REV',
            day: 6,
            account: target.account,
            target: target.id,
            valueDay: target.valueDay,
          },
        ]);
        const without = new Engine(config);
        yield* without.run(events.filter((e) => e.id !== target.id));

        expect(outcome(real)).toEqual(outcome(without));
      }),
    runs,
  );
});

describe('Engine: hold expiry property', () => {
  it.effect.prop(
    'no hold outlives its expiry, and active holds always equal the open authorizations',
    { s: steps(), expiry: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 })) },
    ({ s, expiry }) =>
      Effect.gen(function* () {
        const engine = new Engine({ ...config, holdExpiryDays: expiry });
        const check = () => {
          const open = new Map<string, number>();
          for (const auth of engine.authorizations.all()) {
            if (auth.status !== 'APPROVED') continue;
            open.set(auth.account, (open.get(auth.account) ?? 0) + auth.held);
            // Still open only while its expiry close hasn't happened yet.
            const closedThrough = engine.closed ? engine.day : engine.day - 1;
            expect(auth.decidedDay + expiry).toBeGreaterThan(closedThrough);
          }
          for (const account of ACCOUNTS) {
            expect(engine.authorizations.activeHolds(account)).toBe(open.get(account) ?? 0);
          }
        };
        for (const event of toEvents(s)) {
          yield* Effect.result(engine.submit(event));
          check();
        }
        while (!engine.closed) {
          engine.closeDay();
          check();
        }
      }),
    runs,
  );
});

/** Everything a resend must not change. */
const state = (engine: Engine) => ({
  entries: engine.ledger.entries.map((e) => [e.id, e.amount, e.valueDay, e.bookingDay]),
  authorizations: engine.authorizations.all(),
  interest: engine.interest,
  errors: engine.reports.map((r) => r.errors.length),
});

describe('Engine: idempotency property', () => {
  it.effect.prop(
    'sending every event twice ends exactly like sending it once',
    { s: steps() },
    ({ s }) =>
      Effect.gen(function* () {
        const events = toEvents(s);
        const once = new Engine(config);
        yield* once.run(events);
        const twice = new Engine(config);
        yield* twice.run(events.flatMap((e) => [e, e]));
        expect(state(twice)).toEqual(state(once));
      }),
    runs,
  );
});

describe('Engine: idempotency cut property', () => {
  it.effect.prop(
    'nothing dated before the cut is ever processed, and everything refused as too old was',
    { s: steps(), retention: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 })) },
    ({ s, retention }) =>
      Effect.gen(function* () {
        const engine = new Engine({ ...config, idempotencyRetentionDays: retention });
        for (const event of toEvents(s)) {
          if (engine.closed) break;
          const before = engine.ledger.entries.length;
          // The processing day the event is handled on: it may first close days.
          const today = Math.max(engine.day, event.day);
          const result = yield* Effect.result(engine.submit(event));
          const tooOld = event.day < today - retention;
          const refused = result._tag === 'Failure' && result.failure._tag === 'EventTooOld';
          expect(refused).toBe(tooOld);
          if (tooOld) expect(engine.ledger.entries.length).toBe(before);
        }
      }),
    runs,
  );
});

describe("Engine: properties under the replay's own configuration", () => {
  it.effect.prop(
    'with the control, hold expiry and idempotency cut all on, fees, interest and resends still behave',
    { s: steps() },
    ({ s }) =>
      Effect.gen(function* () {
        const events = toEvents(s);
        const once = new Engine(replayConfig);
        yield* once.run(events);
        // Fee rule: one net fee exactly on the days that closed negative without it.
        for (const d of days) {
          const net = once.ledger.netFees(ACC, d);
          expect(net).toBe(once.ledger.closing(ACC, d) - net < 0 ? -FEE : 0);
        }
        // Every back-valued entry is on a control report, flagged (limit 0, override).
        const flagged = once.reports.flatMap((r) => r.backValued.map((x) => x.event.id));
        const backValued = once.ledger.entries
          .filter((e) => e.valueDay < e.bookingDay && e.source !== 'day-close')
          .map((e) => e.source);
        expect(new Set(flagged)).toEqual(new Set(backValued));
        // Resends change nothing.
        const twice = new Engine(replayConfig);
        yield* twice.run(events.flatMap((e) => [e, e]));
        expect(state(twice)).toEqual(state(once));
      }),
    runs,
  );
});

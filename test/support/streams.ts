// Random event streams for property tests.
//
// The generator draws a list of loose "steps" from a Schema, then turns them
// into a stream the engine could really receive:
// - processing days never go backwards, except for deliberately late events,
//   which are listed after a later day has started (like E10);
// - value days are on or before the event's day, up to 3 days back (like E7);
// - settlements mostly reference an earlier authorization, for an amount up
//   to 120% of its hold (so some exceed it), and sometimes an unknown one;
// - reversals reference an earlier credit or debit, sometimes the same one
//   twice, sometimes one that doesn't exist, and sometimes value-dated before
//   their target (refused since AMBIGUITIES.md item 36).
// - about a quarter of the events are on the BHD account (ACC-002), and credits
//   may be split into up to 3 instalments; settlements and reversals go to the
//   account of what they reference.
// Invalid references are kept on purpose: they must be rejected cleanly.

import { Arbitrary, Schema } from 'effect';
import type { EngineConfig } from '../../src/engine.ts';
import type { Event } from '../../src/events.ts';
import { type Currency, format } from '../../src/money.ts';

export const config: EngineConfig = {
  accounts: [
    { id: 'ACC-001', currency: 'AED' },
    { id: 'ACC-002', currency: 'BHD' },
  ],
  overdraftFee: { AED: 2_500 },
  dailyInterest: { numerator: 4, denominator: 10_000 },
  lastDay: 6,
};

export const ACC = 'ACC-001';

const intBetween = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));

const Step = Schema.Struct({
  kind: Schema.Literals(['Credit', 'Debit', 'Authorization', 'Settlement', 'Reversal']),
  /** Processing day the step arrives on. Sorted, so streams move forward. */
  arrives: intBetween(1, 6),
  /** If > 0, the event is dated this many days before the day it arrives: a late event. */
  lateBy: intBetween(0, 2),
  /** How many days before its own day the event is value-dated. */
  valueBack: intBetween(0, 3),
  /** Amount in fils: 0.01 to 1,000.00 AED. */
  amount: intBetween(1, 100_000),
  /** Picks which earlier authorization or entry a settlement or reversal refers to. */
  pick: intBetween(0, 1_000),
  /** Settlement amount as a percentage of its hold. */
  percent: intBetween(1, 120),
  /** 0 puts the event on the BHD account (ACC-002); 1-3 on ACC-001. */
  account: intBetween(0, 3),
  /** Instalments for a credit. */
  instalments: intBetween(1, 3),
});
type Step = typeof Step.Type;

/** Lower-level arbitrary: a list of steps. Shrinks toward fewer, simpler steps. */
export const steps = (options?: { readonly kinds?: ReadonlyArray<Step['kind']> }) =>
  Arbitrary.array(Arbitrary.schema(Step), { maxLength: 30 }).pipe(
    Arbitrary.map((all) =>
      options?.kinds === undefined ? all : all.filter((s) => options.kinds?.includes(s.kind)),
    ),
  );

/** Turn steps into a valid stream of events for both accounts. */
export function toEvents(all: ReadonlyArray<Step>): Event[] {
  const ordered = all.toSorted((a, b) => a.arrives - b.arrives);
  const events: Event[] = [];
  const auths: Array<{ authId: string; held: number; account: string; currency: Currency }> = [];
  const postings: Array<{ id: string; account: string }> = [];

  ordered.forEach((step, i) => {
    const id = `G${i + 1}`;
    // A late event is listed in arrival order but dated earlier (never before Day 1).
    const day = Math.max(1, step.arrives - step.lateBy);
    const valueDay = Math.max(1, day - step.valueBack);
    const [account, currency] =
      step.account === 0 ? (['ACC-002', 'BHD'] as const) : ([ACC, 'AED'] as const);
    const base = { id, day, valueDay } as const;
    const amount = format(step.amount, currency);

    switch (step.kind) {
      case 'Credit':
        // Credits up to 3x the debit range: otherwise random debits keep the
        // account so negative that almost every authorization is declined.
        events.push({
          ...base,
          account,
          _tag: 'Credit',
          currency,
          amount: format(step.amount * 3, currency),
          ...(step.instalments > 1 ? { instalments: step.instalments } : {}),
        });
        postings.push({ id, account });
        return;
      case 'Debit':
        events.push({ ...base, account, _tag: 'Debit', currency, amount });
        postings.push({ id, account });
        return;
      case 'Authorization': {
        const authId = `Auth-${id}`;
        events.push({ ...base, account, _tag: 'Authorization', currency, authId, amount });
        auths.push({ authId, held: step.amount, account, currency });
        return;
      }
      case 'Settlement': {
        const auth =
          auths.length === 0 || step.pick % 10 === 0 ? undefined : auths[step.pick % auths.length];
        const settled =
          auth === undefined
            ? step.amount
            : Math.max(1, Math.floor((auth.held * step.percent) / 100));
        const on = auth ?? { account, currency };
        events.push({
          ...base,
          account: on.account,
          _tag: 'Settlement',
          currency: on.currency,
          authId: auth?.authId ?? 'Auth-UNKNOWN',
          amount: format(settled, on.currency),
        });
        return;
      }
      case 'Reversal': {
        const target =
          postings.length === 0 || step.pick % 10 === 0
            ? undefined
            : postings[step.pick % postings.length];
        events.push({
          ...base,
          account: target?.account ?? account,
          _tag: 'Reversal',
          target: target?.id ?? 'NO-SUCH-ENTRY',
        });
        return;
      }
    }
  });
  return events;
}

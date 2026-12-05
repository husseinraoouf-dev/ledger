// ─────────────────────────────────────────────────────────────────────────────
// THIS TEST FAILS ON PURPOSE. It runs separately: `pnpm test:failing`.
//
// It states acceptance criterion 6 literally: "after E9, all balances and fees
// return to their pre-E7 values", i.e. once E7 is reversed the account is in
// the state it would be in had E7 never been booked.
//
// It replays the real stream and a counterfactual stream without E7 and E9,
// then compares the two accounts at the end of the window.
// ─────────────────────────────────────────────────────────────────────────────

import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { Engine } from '../../src/engine.ts';
import { config, events } from '../../src/stream.ts';

/** ACC-001's report at the end of the window. */
const endOf = (engine: Engine) => engine.reports.at(-1)?.accounts[0];

describe('Criterion 6, taken literally', () => {
  it.effect('after E9, ACC-001 is as if E7 had never been booked', () =>
    Effect.gen(function* () {
      const real = new Engine(config);
      yield* real.run(events);

      const counterfactual = new Engine(config);
      yield* counterfactual.run(events.filter((e) => e.id !== 'E7' && e.id !== 'E9'));

      // These parts PASS. Our design restores them:
      // - Every day's closing balance and net fee: E9 nets E7 to zero from Day 2
      //   onward, and the fees E7 caused are refunded.
      for (const day of [1, 2, 3, 4, 5, 6]) {
        expect(real.ledger.balance('ACC-001', { valueDay: day })).toBe(
          counterfactual.ledger.balance('ACC-001', { valueDay: day }),
        );
        expect(real.ledger.netFees('ACC-001', day)).toBe(
          counterfactual.ledger.netFees('ACC-001', day),
        );
      }
      expect(endOf(real)?.closing).toBe(endOf(counterfactual)?.closing); // 466.03 both
      // - Interest: back-valued adjustments recompute every day, so both give 1.03.
      expect(real.ledger.find('INTEREST:ACC-001:day-6')?.amount).toBe(
        counterfactual.ledger.find('INTEREST:ACC-001:day-6')?.amount,
      );

      // THIS FAILS, and it is what the test is here to show:
      //
      //   real:            Auth-B DECLINED, no hold,      available 466.03
      //   counterfactual:  Auth-B APPROVED, 90.00 held,   available 376.03
      //
      // On Day 5 Auth-B was decided against an available balance of -155.00,
      // which only existed because of E7. On Day 6, E9 shows that E7 was wrong,
      // but by then the decline has been sent to the merchant. A reversal
      // corrects money; it cannot un-send a decision made on the wrong balance.
      //
      // What this reveals about the design:
      // - The ledger restates the past (balances, fees, interest) but the
      //   authorization log does not, and should not: it records what we told
      //   the outside world, and that is a fact.
      // - So "reversal restores everything" is false in any system that makes
      //   real-time decisions. The honest model separates restatable money
      //   from irreversible decisions.
      // - So it has to be surfaced, not undone. The back-valuation control
      //   report does this: on Day 6 it lists E9 with "Auth-B was DECLINED on
      //   Day 5; with E9 known it would have been APPROVED", for operations to
      //   follow up (contact the customer, let the merchant re-present).
      expect(real.authorizations.get('Auth-B')?.status).toBe(
        counterfactual.authorizations.get('Auth-B')?.status,
      );
      expect(endOf(real)?.available).toBe(endOf(counterfactual)?.available);
    }),
  );
});

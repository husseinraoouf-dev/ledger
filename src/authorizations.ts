// Card authorizations and the holds they place.
//
// A hold is not a ledger entry: it moves no money, it only reduces the
// available balance until the authorization is settled. Like the ledger, the
// authorization log is append-only. An authorization's current state is
// derived from its log records, never edited in place.
//
// Lifecycle modelled here:
//   requested -> DECLINED                    (no hold placed)
//   requested -> APPROVED (hold placed)
//             -> SETTLED  (money posted to the ledger, the whole hold released)
// Other real-world endings (expiry, merchant cancellation, partial or
// multiple settlements) are out of scope and discussed in the architecture doc.

import { Effect } from 'effect';
import {
  AuthorizationAccountMismatch,
  AuthorizationNotOpen,
  SettlementExceedsHold,
  UnknownAuthorization,
} from './errors.ts';
import type { AccountId, Day } from './ledger.ts';
import type { Minor } from './money.ts';

export type AuthStatus = 'APPROVED' | 'DECLINED' | 'SETTLED';

export type AuthRecord =
  | {
      readonly type: 'DECIDED';
      readonly authId: string;
      readonly account: AccountId;
      readonly amount: Minor;
      readonly day: Day;
      readonly approved: boolean;
      /** Available balance the decision was based on, after the hold would apply. */
      readonly availableAfter: Minor;
    }
  | {
      readonly type: 'SETTLED';
      readonly authId: string;
      readonly amount: Minor;
      readonly day: Day;
      /** Part of the hold that was not used by the settlement and goes back to available. */
      readonly released: Minor;
    };

/** Derived view of one authorization. */
export interface Authorization {
  readonly authId: string;
  readonly account: AccountId;
  readonly held: Minor;
  readonly status: AuthStatus;
  readonly decidedDay: Day;
  readonly availableAfter: Minor;
  readonly settledAmount?: Minor;
  readonly settledDay?: Day;
  readonly released?: Minor;
}

/**
 * The approval rule: approve only if available balance (ledger minus active
 * holds) stays at or above zero once this hold is applied.
 */
export function decide(available: Minor, amount: Minor): { approved: boolean; after: Minor } {
  const after = available - amount;
  return { approved: after >= 0, after };
}

export class AuthorizationBook {
  readonly #log: AuthRecord[] = [];

  get log(): ReadonlyArray<AuthRecord> {
    return this.#log;
  }

  get(authId: string): Authorization | undefined {
    let auth: Authorization | undefined;
    for (const r of this.#log) {
      if (r.authId !== authId) continue;
      if (r.type === 'DECIDED') {
        auth = {
          authId,
          account: r.account,
          held: r.amount,
          status: r.approved ? 'APPROVED' : 'DECLINED',
          decidedDay: r.day,
          availableAfter: r.availableAfter,
        };
      } else if (auth !== undefined) {
        auth = {
          ...auth,
          status: 'SETTLED',
          settledAmount: r.amount,
          settledDay: r.day,
          released: r.released,
        };
      }
    }
    return auth;
  }

  all(): ReadonlyArray<Authorization> {
    const ids = [...new Set(this.#log.map((r) => r.authId))];
    return ids.flatMap((id) => this.get(id) ?? []);
  }

  /** Sum of holds that are approved and not yet settled. */
  activeHolds(account: AccountId): Minor {
    return this.all()
      .filter((a) => a.account === account && a.status === 'APPROVED')
      .reduce((sum, a) => sum + a.held, 0);
  }

  /** Record a decision. Throws if the id is reused: the engine must check first. */
  recordDecision(record: Omit<Extract<AuthRecord, { type: 'DECIDED' }>, 'type'>): Authorization {
    if (this.get(record.authId) !== undefined) {
      throw new Error(`authorization ${record.authId} already decided`);
    }
    this.#log.push(Object.freeze({ type: 'DECIDED', ...record }));
    return this.get(record.authId)!;
  }

  /**
   * Check that a settlement may proceed against this authorization.
   * Fails with a typed error if the authorization is unknown, not open,
   * on another account, or smaller than the settlement.
   */
  validateSettlement(
    authId: string,
    account: AccountId,
    amount: Minor,
  ): Effect.Effect<
    Authorization,
    | UnknownAuthorization
    | AuthorizationNotOpen
    | AuthorizationAccountMismatch
    | SettlementExceedsHold
  > {
    const auth = this.get(authId);
    if (auth === undefined) return Effect.fail(new UnknownAuthorization({ authId }));
    if (auth.status !== 'APPROVED') {
      return Effect.fail(new AuthorizationNotOpen({ authId, status: auth.status }));
    }
    if (auth.account !== account) {
      return Effect.fail(
        new AuthorizationAccountMismatch({
          authId,
          authAccount: auth.account,
          settlementAccount: account,
        }),
      );
    }
    if (amount > auth.held) {
      return Effect.fail(new SettlementExceedsHold({ authId, held: auth.held, settled: amount }));
    }
    return Effect.succeed(auth);
  }

  /** Record a validated settlement. The whole hold is released; the unused part goes back to available. */
  recordSettlement(authId: string, amount: Minor, day: Day): Authorization {
    const auth = this.get(authId);
    if (auth?.status !== 'APPROVED') throw new Error(`settling ${authId} without validation`);
    this.#log.push(
      Object.freeze({ type: 'SETTLED', authId, amount, day, released: auth.held - amount }),
    );
    return this.get(authId)!;
  }
}

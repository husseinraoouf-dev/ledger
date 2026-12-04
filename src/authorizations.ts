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
      /** Ledger length when decided: entries with seq >= this were not known to the decision. */
      readonly atLedgerSeq: number;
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
  /** Ledger length when decided: entries with seq >= this were not known to the decision. */
  readonly decidedAtSeq: number;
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

  /** Current view of each authorization, updated as records are appended. */
  readonly #view = new Map<string, Authorization>();
  /** Sum of open holds per account. */
  readonly #holds = new Map<AccountId, Minor>();

  get(authId: string): Authorization | undefined {
    return this.#view.get(authId);
  }

  all(): ReadonlyArray<Authorization> {
    return [...this.#view.values()];
  }

  /** Sum of holds that are approved and not yet settled. */
  activeHolds(account: AccountId): Minor {
    return this.#holds.get(account) ?? 0;
  }

  #apply(r: AuthRecord): Authorization {
    const before = this.#view.get(r.authId);
    let auth: Authorization;
    if (r.type === 'DECIDED') {
      auth = {
        authId: r.authId,
        account: r.account,
        held: r.amount,
        status: r.approved ? 'APPROVED' : 'DECLINED',
        decidedDay: r.day,
        availableAfter: r.availableAfter,
        decidedAtSeq: r.atLedgerSeq,
      };
      if (r.approved) this.#holds.set(r.account, this.activeHolds(r.account) + r.amount);
    } else {
      if (before === undefined) throw new Error(`settlement record for unknown ${r.authId}`);
      auth = {
        ...before,
        status: 'SETTLED',
        settledAmount: r.amount,
        settledDay: r.day,
        released: r.released,
      };
      this.#holds.set(before.account, this.activeHolds(before.account) - before.held);
    }
    this.#view.set(r.authId, auth);
    return auth;
  }

  /** Record a decision. Throws if the id is reused: the engine must check first. */
  recordDecision(record: Omit<Extract<AuthRecord, { type: 'DECIDED' }>, 'type'>): Authorization {
    if (this.get(record.authId) !== undefined) {
      throw new Error(`authorization ${record.authId} already decided`);
    }
    const frozen: AuthRecord = Object.freeze({ type: 'DECIDED', ...record });
    this.#log.push(frozen);
    return this.#apply(frozen);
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
    const frozen: AuthRecord = Object.freeze({
      type: 'SETTLED',
      authId,
      amount,
      day,
      released: auth.held - amount,
    });
    this.#log.push(frozen);
    return this.#apply(frozen);
  }
}

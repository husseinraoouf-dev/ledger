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
//             -> EXPIRED  (never settled in time: hold released at day close)
//                -> SETTLED (late presentment: posted anyway and flagged, no hold left)
// Other real-world endings (merchant cancellation, multiple settlements)
// are out of scope and discussed in the architecture doc.

import { Effect } from 'effect';
import {
  AuthorizationAccountMismatch,
  AuthorizationNotOpen,
  SettlementExceedsHold,
  UnknownAuthorization,
} from './errors.ts';
import type { AccountId, Day } from './ledger.ts';
import type { Minor } from './money.ts';

export type AuthStatus = 'APPROVED' | 'DECLINED' | 'SETTLED' | 'EXPIRED';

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
      readonly decidedAtSeq: number;
    }
  | {
      readonly type: 'SETTLED';
      readonly authId: string;
      readonly amount: Minor;
      readonly day: Day;
      /** Part of the hold that was not used by the settlement and goes back to available. */
      readonly released: Minor;
    }
  | {
      /** The hold's validity period ran out without a settlement. */
      readonly type: 'EXPIRED';
      readonly authId: string;
      readonly day: Day;
    };

/** What every authorization has, whatever its state. */
interface AuthorizationBase {
  readonly authId: string;
  readonly account: AccountId;
  readonly held: Minor;
  readonly decidedDay: Day;
  readonly availableAfter: Minor;
  /** Ledger length when decided: entries with seq >= this were not known to the decision. */
  readonly decidedAtSeq: number;
}

/**
 * Derived view of one authorization: a union on `status`, so each state
 * carries exactly the fields that exist in it (a SETTLED one always has its
 * settled amount; an EXPIRED one always has its expiry day).
 */
export type Authorization = AuthorizationBase &
  (
    | { readonly status: 'APPROVED' }
    | { readonly status: 'DECLINED' }
    | { readonly status: 'EXPIRED'; readonly expiredDay: Day }
    | {
        readonly status: 'SETTLED';
        readonly settledAmount: Minor;
        readonly settledDay: Day;
        /** Part of the hold given back to available by the settlement (0 if it had expired). */
        readonly released: Minor;
        /** Settled after its hold had expired: posted anyway, and flagged. */
        readonly latePresentment: boolean;
        /** Set on a late presentment: the day the hold expired. */
        readonly expiredDay?: Day;
      }
  );

/** The fields every state shares, without the state-specific ones. */
function baseOf(auth: Authorization): AuthorizationBase {
  const { authId, account, held, decidedDay, availableAfter, decidedAtSeq } = auth;
  return { authId, account, held, decidedDay, availableAfter, decidedAtSeq };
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
  /** Authorization ids per account, so per-account questions never scan other accounts. */
  readonly #byAccount = new Map<AccountId, string[]>();

  get(authId: string): Authorization | undefined {
    return this.#view.get(authId);
  }

  all(): ReadonlyArray<Authorization> {
    return [...this.#view.values()];
  }

  /** One account's authorizations, in the order they were decided. */
  forAccount(account: AccountId): ReadonlyArray<Authorization> {
    return (this.#byAccount.get(account) ?? []).flatMap((id) => this.#view.get(id) ?? []);
  }

  /** Sum of holds that are approved and not yet settled or expired. */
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
        decidedAtSeq: r.decidedAtSeq,
      };
      if (r.approved) this.#holds.set(r.account, this.activeHolds(r.account) + r.amount);
      const ids = this.#byAccount.get(r.account);
      if (ids === undefined) this.#byAccount.set(r.account, [r.authId]);
      else ids.push(r.authId);
    } else if (r.type === 'EXPIRED') {
      if (before === undefined) throw new Error(`expiry record for unknown ${r.authId}`);
      auth = { ...baseOf(before), status: 'EXPIRED', expiredDay: r.day };
      this.#holds.set(before.account, this.activeHolds(before.account) - before.held);
    } else {
      if (before === undefined) throw new Error(`settlement record for unknown ${r.authId}`);
      const late = before.status === 'EXPIRED';
      auth = {
        ...baseOf(before),
        status: 'SETTLED',
        settledAmount: r.amount,
        settledDay: r.day,
        released: r.released,
        latePresentment: late,
        ...(late ? { expiredDay: before.expiredDay } : {}),
      };
      // An expired hold was already released; only a live one comes off now.
      if (!late) this.#holds.set(before.account, this.activeHolds(before.account) - before.held);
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

  /** Release an approved hold whose validity period has run out. */
  recordExpiry(authId: string, day: Day): Authorization {
    if (this.get(authId)?.status !== 'APPROVED') throw new Error(`expiring ${authId}: not open`);
    const frozen: AuthRecord = Object.freeze({ type: 'EXPIRED', authId, day });
    this.#log.push(frozen);
    return this.#apply(frozen);
  }

  /**
   * Check that a settlement may proceed against this authorization.
   * Fails with a typed error if the authorization is unknown, declined or
   * already settled, on another account, or smaller than the settlement.
   * An expired authorization may still be settled: a late presentment.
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
    if (auth.status !== 'APPROVED' && auth.status !== 'EXPIRED') {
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

  /**
   * Record a validated settlement. A live hold is released in full; the unused
   * part goes back to available. An expired hold was released already (0 now).
   */
  recordSettlement(authId: string, amount: Minor, day: Day): Authorization {
    const auth = this.get(authId);
    if (auth?.status !== 'APPROVED' && auth?.status !== 'EXPIRED') {
      throw new Error(`settling ${authId} without validation`);
    }
    const frozen: AuthRecord = Object.freeze({
      type: 'SETTLED',
      authId,
      amount,
      day,
      released: auth.status === 'APPROVED' ? auth.held - amount : 0,
    });
    this.#log.push(frozen);
    return this.#apply(frozen);
  }
}

// Business-level rejections. Each is an expected outcome of replaying bad or
// conflicting input, so it is a typed failure in the Effect error channel and
// ends up in the day's "errors" output. Bugs in our own code are not listed
// here: they throw and become defects.

import { Data } from 'effect';
import type { AuthStatus } from './authorizations.ts';
import type { AccountId, Day } from './ledger.ts';
import type { Currency, Minor } from './money.ts';

export class UnknownAccount extends Data.TaggedError('UnknownAccount')<{
  readonly account: AccountId;
}> {}

export class CurrencyMismatch extends Data.TaggedError('CurrencyMismatch')<{
  readonly account: AccountId;
  readonly expected: Currency;
  readonly got: Currency;
}> {}

/** A settlement names an authorization the ledger has never seen. */
export class UnknownAuthorization extends Data.TaggedError('UnknownAuthorization')<{
  readonly authId: string;
}> {}

/** A settlement names an authorization that was declined or already settled. */
export class AuthorizationNotOpen extends Data.TaggedError('AuthorizationNotOpen')<{
  readonly authId: string;
  readonly status: AuthStatus;
}> {}

/** A settlement names an authorization that belongs to another account. */
export class AuthorizationAccountMismatch extends Data.TaggedError('AuthorizationAccountMismatch')<{
  readonly authId: string;
  readonly authAccount: AccountId;
  readonly settlementAccount: AccountId;
}> {}

/** A settlement for more than was held. Out of scope (see AMBIGUITIES.md), so refused. */
export class SettlementExceedsHold extends Data.TaggedError('SettlementExceedsHold')<{
  readonly authId: string;
  readonly held: Minor;
  readonly settled: Minor;
}> {}

/** A settlement value-dated before the day its authorization was decided. */
export class SettlementBeforeAuthorization extends Data.TaggedError(
  'SettlementBeforeAuthorization',
)<{
  readonly authId: string;
  readonly valueDay: Day;
  readonly decidedDay: Day;
}> {}

/** A reversal names an entry that does not exist, or one that can't be reversed. */
export class ReversalTargetInvalid extends Data.TaggedError('ReversalTargetInvalid')<{
  readonly target: string;
  readonly reason: string;
}> {}

export class AlreadyReversed extends Data.TaggedError('AlreadyReversed')<{
  readonly target: string;
  readonly by: string;
}> {}

/**
 * An event id already used by a different event, or one that would clash with
 * an existing ledger entry id. A resend of the *same* event is not an error:
 * it is answered with the original outcome (idempotency).
 */
export class DuplicateEventId extends Data.TaggedError('DuplicateEventId')<{
  readonly eventId: string;
  readonly firstDay: Day;
  /** What already holds the id: an earlier event, or a ledger entry (e.g. an instalment's). */
  readonly clashesWith: 'event' | 'entry';
}> {}

/**
 * An event dated before the idempotency cut: too old to accept. Its id may no
 * longer be remembered, so it can't be told apart from a resend; refusing it
 * is what makes forgetting (archiving) ids before the cut safe.
 */
export class EventTooOld extends Data.TaggedError('EventTooOld')<{
  readonly eventId: string;
  readonly day: Day;
  readonly cutDay: Day;
}> {}

/** An authorization id that was already decided, sent again under a new event id. */
export class AuthorizationIdReused extends Data.TaggedError('AuthorizationIdReused')<{
  readonly authId: string;
  readonly eventId: string;
}> {}

/** Value-dated further back than the back-value limit allows, without a second approval. */
export class BackValueBeyondLimit extends Data.TaggedError('BackValueBeyondLimit')<{
  readonly eventId: string;
  readonly valueDay: Day;
  readonly bookingDay: Day;
  readonly backValueDays: number;
}> {}

/** An event value-dated after its own day. Forward-dated entries are out of scope. */
export class ValueDateInFuture extends Data.TaggedError('ValueDateInFuture')<{
  readonly eventId: string;
  readonly valueDay: Day;
  readonly bookingDay: Day;
}> {}

/** An event whose day or value day is not a whole day inside the window. */
export class OutsideWindow extends Data.TaggedError('OutsideWindow')<{
  readonly eventId: string;
  /** Which date is wrong. */
  readonly field: 'day' | 'valueDay';
  readonly value: number;
}> {}

/** An event submitted after every day of the window has closed. */
export class WindowClosed extends Data.TaggedError('WindowClosed')<{
  readonly eventId: string;
}> {}

/** An event that is structurally unusable for a reason no more specific error covers. */
export class MalformedEvent extends Data.TaggedError('MalformedEvent')<{
  readonly eventId: string;
  readonly reason: string;
}> {}

/** An event id in the namespace the engine uses for its own entries (fees, interest). */
export class ReservedEventId extends Data.TaggedError('ReservedEventId')<{
  readonly eventId: string;
  readonly prefix: string;
}> {}

/**
 * An account went negative but no overdraft fee is defined in its currency.
 * The only fee in the spec is AED 25.00; we don't invent an FX rate to charge
 * it to a BHD account, so the day close reports this instead.
 */
export class OverdraftFeeNotConfigured extends Data.TaggedError('OverdraftFeeNotConfigured')<{
  readonly account: AccountId;
  readonly currency: Currency;
  readonly valueDay: Day;
}> {}

export type LedgerError =
  | UnknownAccount
  | CurrencyMismatch
  | UnknownAuthorization
  | AuthorizationNotOpen
  | AuthorizationAccountMismatch
  | SettlementExceedsHold
  | SettlementBeforeAuthorization
  | ReversalTargetInvalid
  | AlreadyReversed
  | ValueDateInFuture
  | BackValueBeyondLimit
  | DuplicateEventId
  | EventTooOld
  | AuthorizationIdReused
  | OutsideWindow
  | WindowClosed
  | ReservedEventId
  | MalformedEvent
  | OverdraftFeeNotConfigured;

// The engine: applies events in arrival order and closes each processing day.
//
// Processing days only move forward. An event for a later day first closes
// every day in between. An event for a day already closed (E10) is a late
// arrival: it is booked on the current day and keeps its value date, so it
// restates the past like any other back-valued entry.
//
// Day close, for each account. Each step starts from the earliest value day an
// event touched since the last close (today if none): earlier days were settled
// at a previous close and can't have changed.
//   Fees. Walk the value days from there to today. A day is fee-worthy when
//   its closing balance, not counting its own fee, is negative. Charge a
//   missing fee, or reverse a fee that is no longer warranted, as a new entry
//   booked today and value-dated to that day. Walking in order matters: a fee
//   lowers the balance of every later day.
//
//   Interest. For each of those past days, recompute the accrual on the restated closing
//   balance and record the difference as an adjustment. Then record today's
//   accrual. Accruals live in their own append-only journal; they are not
//   money in the account until capitalized.
//
//   Capitalization, on the last day only: credit the sum of every accrual
//   and adjustment as one INTEREST entry.
//
//   Restatements. List each of those past days whose closing balance differs from the
//   one we last reported, so the output shows what a late entry changed.

import { createHash } from 'node:crypto';
import { Effect, Result } from 'effect';
import { type Authorization, AuthorizationBook, decide } from './authorizations.ts';
import {
  AlreadyReversed,
  BackValueBeyondLimit,
  CurrencyMismatch,
  type LedgerError,
  OutsideWindow,
  SettlementBeforeAuthorization,
  MalformedEvent,
  ReservedEventId,
  WindowClosed,
  EventTooOld,
  DuplicateEventId,
  AuthorizationIdReused,
  OverdraftFeeNotConfigured,
  ReversalTargetInvalid,
  UnknownAccount,
  ValueDateInFuture,
} from './errors.ts';
import { type Approval, APPROVAL_REASONS, type Event } from './events.ts';
import { type Account, type AccountId, type Day, type Entry, FIRST_DAY, Ledger } from './ledger.ts';
import {
  type Currency,
  mulDivRoundHalfUp,
  InvalidAmount,
  type Minor,
  parse,
  split,
} from './money.ts';

export interface EngineConfig {
  readonly accounts: ReadonlyArray<Account>;
  /** Overdraft fee per currency. A currency without one can't be charged (see errors.ts). */
  readonly overdraftFee: Readonly<Partial<Record<Currency, Minor>>>;
  /** Daily interest rate as an exact fraction: 0.04% = 4 / 10000. */
  readonly dailyInterest: { readonly numerator: number; readonly denominator: number };
  readonly lastDay: Day;
  /**
   * How many days an approved hold stays valid without a settlement. At the
   * close of day `decidedDay + holdExpiryDays` it expires and is released. A
   * settlement that still arrives later is posted and flagged (late
   * presentment). Unset: holds never expire.
   */
  readonly holdExpiryDays?: number;
  /**
   * How long event ids are remembered for resend detection, in days. Events
   * dated before `today - idempotencyRetentionDays` (the idempotency cut) are
   * refused as too old: ids before the cut could then be archived without a
   * late resend ever being processed twice. Unset: no cut.
   */
  readonly idempotencyRetentionDays?: number;
  /**
   * The back-valuation control, shaped like a core banking "back value days"
   * limit. An entry may be value-dated up to `backValueDays` before its booking
   * day as normal. Beyond that it needs a second approval (`event.approval`):
   * - 'error':    rejected without one (BackValueBeyondLimit), nothing posted;
   * - 'override': posted without one, and the override is flagged for review;
   * - 'ignore':   no check.
   * The value date is never moved. Every back-valued entry goes on the day's
   * exception report, with the authorization decisions it would have changed.
   * Unset: no control and no report.
   */
  readonly backValueControl?: {
    readonly backValueDays: number;
    readonly beyondLimit: 'error' | 'override' | 'ignore';
  };
}

/** An authorization decided before a back-valued entry was known, that the entry would flip. */
export interface DecisionImpact {
  readonly authId: string;
  readonly decidedDay: Day;
  readonly approved: boolean;
  /** Available after the hold, as decided. */
  readonly availableAfter: Minor;
  /** The same, had the back-valued entry been known (first order: its own amount only). */
  readonly availableWith: Minor;
}

/** One line of the back-valuation exception report. */
export interface BackValueException {
  readonly event: Event;
  readonly account: AccountId;
  readonly valueDay: Day;
  readonly bookingDay: Day;
  /** Net amount of the event's entries. */
  readonly amount: Minor;
  /** The second approval, if the event carried one. */
  readonly approval?: Approval;
  /** Value-dated further back than the back-value limit allows. */
  readonly beyondLimit: boolean;
  /** Whether the limit is checked at all: false under 'ignore'. */
  readonly checked: boolean;
  readonly decisions: ReadonlyArray<DecisionImpact>;
}

export type EngineError = LedgerError | InvalidAmount;

export interface InterestRecord {
  readonly account: AccountId;
  readonly kind: 'ACCRUAL' | 'ADJUSTMENT';
  /** The value day the interest was earned on. */
  readonly forDay: Day;
  readonly bookingDay: Day;
  readonly amount: Minor;
}

export type EventStatus = 'BOOKED' | 'APPROVED' | 'DECLINED' | 'SETTLED' | 'REVERSED' | 'REJECTED';

export interface EventOutcome {
  readonly event: Event;
  readonly status: EventStatus;
  /** True when the event arrived after its own day had closed. */
  readonly late: boolean;
  readonly entries: ReadonlyArray<Entry>;
  readonly error?: EngineError;
  /** Set on a resend of an event already processed: the day it was first processed. Nothing new is posted. */
  readonly duplicateOf?: Day;
}

type Applied = Omit<EventOutcome, 'late'>;

export interface Restatement {
  readonly valueDay: Day;
  /** Closing balance we reported for this day at an earlier close. */
  readonly before: Minor;
  readonly after: Minor;
  /** The new closing without any overdraft fees (net of refunds) up to that day. */
  readonly beforeFees: Minor;
}

export interface AccountDayReport {
  readonly account: Account;
  readonly closing: Minor;
  readonly activeHolds: Minor;
  readonly available: Minor;
  /** FEE and FEE_REVERSAL entries booked during this day's close. */
  readonly fees: ReadonlyArray<Entry>;
  /** Interest accruals and adjustments recorded during this day's close. */
  readonly interest: ReadonlyArray<InterestRecord>;
  /** The INTEREST entry, on the day interest is capitalized. */
  readonly capitalized?: Entry;
  /** Past days whose closing balance changed since we last reported them. */
  readonly restated: ReadonlyArray<Restatement>;
}

/** One line of a day's errors: the event it belongs to, if any, and why. */
export interface DayError {
  readonly eventId?: string;
  readonly error: EngineError;
}

export interface DayReport {
  readonly day: Day;
  readonly events: ReadonlyArray<EventOutcome>;
  readonly accounts: ReadonlyArray<AccountDayReport>;
  readonly authorizations: ReadonlyArray<Authorization>;
  /** Rejected events (with their id) and day-close problems (without one). */
  readonly errors: ReadonlyArray<DayError>;
  /** Back-valuation exception report: every back-valued entry booked this day. */
  readonly backValued: ReadonlyArray<BackValueException>;
}

/** A stable text form of an event (keys sorted), to tell a resend from a different event. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    // Plain code-unit order, not localeCompare: the hash must not depend on locale.
    // A key set to undefined is the same as a missing key.
    const entries = Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * Parse an event's amount. Events carry their direction in their type (a Credit
 * adds, a Debit or Settlement takes away), so the amount itself must be a plain
 * positive number: no sign, and not zero. Signed amounts exist only on ledger
 * entries, which the engine writes itself (refunds, reversals, adjustments).
 */
function eventAmount(text: string, currency: Currency): Effect.Effect<Minor, InvalidAmount> {
  if (text !== text.trim()) {
    return Effect.fail(
      new InvalidAmount({ text, currency, reason: 'surrounding spaces are not part of an amount' }),
    );
  }
  if (/^[-+]/.test(text)) {
    return Effect.fail(
      new InvalidAmount({
        text,
        currency,
        reason: 'event amounts are unsigned; the event type gives the direction',
      }),
    );
  }
  return Effect.fromResult(parse(text, currency)).pipe(
    Effect.flatMap((minor) =>
      minor <= 0
        ? Effect.fail(new InvalidAmount({ text, currency, reason: 'must be greater than zero' }))
        : minor > MAX_EVENT_MINOR
          ? Effect.fail(
              new InvalidAmount({
                text,
                currency,
                reason: 'larger than any single event accepted',
              }),
            )
          : Effect.succeed(minor),
    ),
  );
}

/** SHA-256 of an event's canonical form: what the idempotency map keeps instead of the event. */
function contentHash(event: Event): string {
  // "1 instalment" and "no instalments" are the same credit, so they hash alike.
  const normal =
    event._tag === 'Credit' && event.instalments === 1
      ? { ...event, instalments: undefined }
      : event;
  return createHash('sha256').update(canonical(normal)).digest('hex');
}

/**
 * A bad configuration is a programming error, not a business outcome: refuse
 * it up front, before it can double-close an account or book a "fee" as a credit.
 */
function failConfig(what: string): never {
  throw new RangeError(`invalid engine config: ${what}`);
}

const wholeAtLeast = (n: number, min: number): boolean => Number.isInteger(n) && n >= min;

function validateConfig(config: EngineConfig): void {
  const ids = config.accounts.map((a) => a.id);
  if (ids.length === 0) failConfig('no accounts');
  if (new Set(ids).size !== ids.length) failConfig('duplicate account ids');
  if (ids.some((id) => id === '')) failConfig('empty account id');
  for (const [currency, fee] of Object.entries(config.overdraftFee)) {
    if (fee !== undefined && !wholeAtLeast(fee, 1))
      failConfig(`${currency} fee must be a positive integer`);
  }
  const { numerator, denominator } = config.dailyInterest;
  if (!wholeAtLeast(numerator, 0) || !wholeAtLeast(denominator, 1) || numerator >= denominator) {
    failConfig('daily interest must be a fraction from 0 up to, not including, 1');
  }
  if (!wholeAtLeast(config.lastDay, FIRST_DAY))
    failConfig('lastDay must be a whole day from Day 1');
  for (const [name, value] of [
    ['holdExpiryDays', config.holdExpiryDays],
    ['idempotencyRetentionDays', config.idempotencyRetentionDays],
    ['backValueControl.backValueDays', config.backValueControl?.backValueDays],
  ] as const) {
    if (value !== undefined && !wholeAtLeast(value, 0))
      failConfig(`${name} must be a whole number of days`);
  }
}

/** What callers may do with the engine's ledger: read it, never write it. */
export type LedgerView = Pick<
  Ledger,
  'entries' | 'find' | 'reversalOf' | 'forAccount' | 'balance' | 'closing' | 'netFees'
>;

/** What callers may do with the engine's authorization book: read it. */
export type AuthorizationView = Pick<
  AuthorizationBook,
  'log' | 'get' | 'all' | 'forAccount' | 'activeHolds'
>;

/**
 * Most instalments one credit may be split into: 12, a year of monthly parts.
 * A sanity bound, not a business rule; above it, a single event could write
 * an unbounded number of entries (200,000 instalments wrote 200,000).
 */
const MAX_INSTALMENTS = 12;

function freezeConfig(config: EngineConfig): EngineConfig {
  return Object.freeze({
    ...config,
    accounts: Object.freeze(config.accounts.map((a) => Object.freeze({ ...a }))),
    overdraftFee: Object.freeze({ ...config.overdraftFee }),
    dailyInterest: Object.freeze({ ...config.dailyInterest }),
    ...(config.backValueControl === undefined
      ? {}
      : { backValueControl: Object.freeze({ ...config.backValueControl }) }),
  });
}

/** Rejections that don't spend the event id (see #reject). */
const NOT_REMEMBERED: ReadonlySet<EngineError['_tag']> = new Set([
  'DuplicateEventId',
  'EventTooOld',
  'OutsideWindow',
  'ValueDateInFuture',
  'ReservedEventId',
  'MalformedEvent',
  // Refused for want of a second approval: the same event, approved, must still go through.
  'BackValueBeyondLimit',
]);

/**
 * The largest single event amount, in minor units: 10^13 (AED 100 billion, BHD
 * 10 billion). Far above any real card or transfer, and far below the 2^53 limit
 * of exact integers, so sums of many events stay exact too.
 */
const MAX_EVENT_MINOR = 10_000_000_000_000;

/** `source` of the entries the engine writes at a day's close; no event may use it as an id. */
export const DAY_CLOSE = 'day-close';

/** Id prefixes of the entries the engine writes itself; event ids may not use them. */
const RESERVED_ID_PREFIXES = ['FEE:', 'FEE-REVERSAL:', 'INTEREST:'] as const;

/** What is remembered per processed event id. */
interface Processed {
  readonly hash: string;
  readonly status: EventStatus;
  readonly error?: EngineError;
  /** Processing day it was first handled on. */
  readonly day: Day;
  /** Whether it arrived late the first time; a resend reports the same. */
  readonly late: boolean;
}

export class Engine {
  readonly #ledger = new Ledger();
  readonly #authorizations = new AuthorizationBook();

  readonly #interest: InterestRecord[] = [];
  /** Interest recorded per account and value day: the journal, summed as it is written. */
  readonly #interestByDay = new Map<AccountId, Map<Day, Minor>>();
  /** Last closing balance we reported for each (account, value day). */
  readonly #reported = new Map<AccountId, Map<Day, Minor>>();
  readonly #config: EngineConfig;
  readonly #accounts: ReadonlyMap<AccountId, Account>;
  readonly #reports: DayReport[] = [];
  #day: Day = FIRST_DAY;
  #closed = false;
  #outcomes: EventOutcome[] = [];
  #dayErrors: DayError[] = [];
  #backValued: BackValueException[] = [];
  /**
   * Per account, the earliest value day touched by an event since the last close.
   * A close only re-checks from there: earlier days can't have changed. Without
   * back-valued entries that is just today, however long the history.
   */
  readonly #touchedFrom = new Map<AccountId, Day>();
  /**
   * Every event processed so far, by id: a hash of its content and its outcome,
   * enough to answer a resend (idempotency) without keeping the event itself.
   */
  readonly #processed = new Map<string, Processed>();
  /** Approved holds by the day they expire, so a close finds them without a scan. */
  readonly #expiringOn = new Map<Day, string[]>();

  /** The ledger, read-only: only the engine appends. */
  get ledger(): LedgerView {
    return this.#ledger;
  }

  /** The authorization book, read-only: only the engine records decisions. */
  get authorizations(): AuthorizationView {
    return this.#authorizations;
  }

  constructor(config: EngineConfig) {
    validateConfig(config);
    // A frozen copy: changing the caller's object later can't change this engine.
    this.#config = freezeConfig(config);
    this.#accounts = new Map(this.#config.accounts.map((a) => [a.id, a]));
  }

  get day(): Day {
    return this.#day;
  }

  get closed(): boolean {
    return this.#closed;
  }

  get interest(): ReadonlyArray<InterestRecord> {
    return this.#interest;
  }

  /** The configuration this engine runs with. */
  get config(): EngineConfig {
    return this.#config;
  }

  get reports(): ReadonlyArray<DayReport> {
    return this.#reports;
  }

  /**
   * Feed one event. Closes any days between the current day and the event's
   * day first. A business rejection is recorded in the day's outcomes and
   * also returned in the error channel, so callers may handle it.
   */
  submit(event: Event): Effect.Effect<EventOutcome, EngineError> {
    return Effect.gen({ self: this }, function* () {
      // Nothing can be booked once every day has closed. Not a day's outcome:
      // there is no day left to report it on.
      if (this.#closed) return yield* Effect.fail(new WindowClosed({ eventId: event.id }));
      // Malformed events next: they never reach the ledger or the id map.
      const malformed = this.#malformed(event);
      if (malformed !== undefined) return yield* this.#reject(event, malformed);
      // The cut comes before the resend check: below it an id may already be
      // forgotten, so the answer must not depend on whether it still is.
      const retention = this.#config.idempotencyRetentionDays;
      if (retention !== undefined && event.day < this.#day - retention) {
        return yield* this.#reject(
          event,
          new EventTooOld({ eventId: event.id, day: event.day, cutDay: this.#day - retention }),
        );
      }
      const seen = this.#processed.get(event.id);
      if (seen !== undefined) return yield* this.#resend(event, seen);
      while (this.#day < event.day) this.closeDay();
      const late = event.day < this.#day;
      const applied = yield* Effect.result(this.#apply(event));
      if (Result.isFailure(applied)) return yield* this.#reject(event, applied.failure, late);
      const outcome: EventOutcome = { ...applied.success, late };
      this.#outcomes.push(outcome);
      this.#remember(event, outcome);
      this.#recordBackValue(outcome);
      for (const e of outcome.entries) {
        const from = this.#touchedFrom.get(e.account);
        if (from === undefined || e.valueDay < from) this.#touchedFrom.set(e.account, e.valueDay);
      }
      return outcome;
    });
  }

  /** Feed the whole stream, carry on past rejections, and close through the last day. */
  run(events: ReadonlyArray<Event>): Effect.Effect<ReadonlyArray<DayReport>> {
    return Effect.gen({ self: this }, function* () {
      for (const event of events) {
        // A rejection is already in the day's report; move on to the next event.
        yield* Effect.result(this.submit(event));
      }
      while (!this.#closed) this.closeDay();
      return this.#reports;
    });
  }

  /** Balance available to spend right now: today's ledger balance minus active holds. */
  available(account: AccountId): Minor {
    return (
      this.#ledger.balance(account, { valueDay: this.#day }) -
      this.#authorizations.activeHolds(account)
    );
  }

  /**
   * Structural checks every event must pass: whole days inside the window, a
   * value day not after the event's own day, and an id outside the namespace
   * the engine uses for its own entries.
   */
  #malformed(
    event: Event,
  ): OutsideWindow | ValueDateInFuture | ReservedEventId | MalformedEvent | undefined {
    const inWindow = (d: number) =>
      Number.isInteger(d) && d >= FIRST_DAY && d <= this.#config.lastDay;
    if (!inWindow(event.day)) {
      return new OutsideWindow({ eventId: event.id, field: 'day', value: event.day });
    }
    if (!inWindow(event.valueDay)) {
      return new OutsideWindow({ eventId: event.id, field: 'valueDay', value: event.valueDay });
    }
    // Against the event's own day, not the day it happens to be processed on:
    // a late event must not become forward-dated-but-allowed by arriving late.
    if (event.valueDay > event.day) {
      return new ValueDateInFuture({
        eventId: event.id,
        valueDay: event.valueDay,
        bookingDay: event.day,
      });
    }
    if (event.id.trim() === '') {
      return new MalformedEvent({ eventId: event.id, reason: 'the event id is empty' });
    }
    if (event.id !== event.id.trim()) {
      return new MalformedEvent({
        eventId: event.id,
        reason: 'the event id has surrounding spaces',
      });
    }
    if (event.id === DAY_CLOSE)
      return new ReservedEventId({ eventId: event.id, prefix: DAY_CLOSE });
    const prefix = RESERVED_ID_PREFIXES.find((p) => event.id.startsWith(p));
    if (prefix !== undefined) return new ReservedEventId({ eventId: event.id, prefix });
    // An approval vouches for a back-valued *entry*; an authorization posts none.
    if (event._tag === 'Authorization' && event.approval !== undefined) {
      return new MalformedEvent({
        eventId: event.id,
        reason: 'an authorization posts no entry, so an approval means nothing on it',
      });
    }
    // An approval must name its checker and a known reason, or it vouches for nothing.
    if (event.approval !== undefined) {
      if (event.approval.approvedBy.trim() === '') {
        return new MalformedEvent({ eventId: event.id, reason: 'the approval names no approver' });
      }
      if (!(APPROVAL_REASONS as ReadonlyArray<string>).includes(event.approval.reason)) {
        return new MalformedEvent({
          eventId: event.id,
          reason: `"${event.approval.reason}" is not an approval reason`,
        });
      }
    }
    return undefined;
  }

  #reject(event: Event, error: EngineError, late = false): Effect.Effect<never, EngineError> {
    const outcome: EventOutcome = { event, status: 'REJECTED', late, entries: [], error };
    this.#outcomes.push(outcome);
    this.#dayErrors.push({ eventId: event.id, error });
    // A rejection is an outcome too: a resend gets the same answer, not a second try.
    // A clash on the id itself is not remembered, so it can't shadow the original.
    // Neither is a malformed event: it was never accepted, so its id isn't spent.
    if (!NOT_REMEMBERED.has(error._tag)) {
      this.#remember(event, outcome);
    }
    return Effect.fail(error);
  }

  /**
   * An event id seen before. The same event again is a resend: answer with the
   * original outcome, post nothing, and don't count a second error. A different
   * event under the same id is a conflict, rejected with DuplicateEventId.
   */
  #remember(event: Event, outcome: EventOutcome): void {
    this.#processed.set(event.id, {
      hash: contentHash(event),
      status: outcome.status,
      ...(outcome.error === undefined ? {} : { error: outcome.error }),
      day: this.#day,
      late: outcome.late,
    });
  }

  #resend(event: Event, seen: Processed): Effect.Effect<EventOutcome, EngineError> {
    if (contentHash(event) !== seen.hash) {
      return this.#reject(
        event,
        new DuplicateEventId({ eventId: event.id, firstDay: seen.day, clashesWith: 'event' }),
      );
    }
    const { status, error, late } = seen;
    const outcome: EventOutcome = {
      event,
      status,
      late,
      entries: [],
      duplicateOf: seen.day,
      ...(error === undefined ? {} : { error }),
    };
    this.#outcomes.push(outcome);
    return error === undefined ? Effect.succeed(outcome) : Effect.fail(error);
  }

  /** Fail if any of these entry ids is already in the ledger (e.g. an event named like an instalment). */
  #idsFree(event: Event, ids: ReadonlyArray<string>): Effect.Effect<void, DuplicateEventId> {
    const taken = ids.map((id) => this.#ledger.find(id)).find((e) => e !== undefined);
    return taken === undefined
      ? Effect.void
      : Effect.fail(
          new DuplicateEventId({
            eventId: event.id,
            firstDay: taken.bookingDay,
            clashesWith: 'entry',
          }),
        );
  }

  #account(
    id: AccountId,
    currency?: Currency,
  ): Effect.Effect<Account, UnknownAccount | CurrencyMismatch> {
    const account = this.#accounts.get(id);
    if (account === undefined) return Effect.fail(new UnknownAccount({ account: id }));
    if (currency !== undefined && currency !== account.currency) {
      return Effect.fail(
        new CurrencyMismatch({ account: id, expected: account.currency, got: currency }),
      );
    }
    return Effect.succeed(account);
  }

  #apply(event: Event): Effect.Effect<Applied, EngineError> {
    const bookingDay = this.#day;
    const control = this.#config.backValueControl;
    if (
      control?.beyondLimit === 'error' &&
      event._tag !== 'Authorization' &&
      bookingDay - event.valueDay > control.backValueDays &&
      event.approval === undefined
    ) {
      return Effect.fail(
        new BackValueBeyondLimit({
          eventId: event.id,
          valueDay: event.valueDay,
          bookingDay,
          backValueDays: control.backValueDays,
        }),
      );
    }
    switch (event._tag) {
      case 'Credit':
        return this.#post(event, 'CREDIT', event.instalments ?? 1);
      case 'Debit':
        return this.#post(event, 'DEBIT', 1);
      case 'Authorization':
        return this.#authorize(event);
      case 'Settlement':
        return this.#settle(event);
      case 'Reversal':
        return this.#reverse(event);
    }
  }

  /** Book a credit or debit. Booked events are not checked for funds: they already happened. */
  #post(
    event: Extract<Event, { _tag: 'Credit' | 'Debit' }>,
    kind: 'CREDIT' | 'DEBIT',
    instalments: number,
  ): Effect.Effect<Applied, EngineError> {
    return Effect.gen({ self: this }, function* () {
      const account = yield* this.#account(event.account, event.currency);
      const amount = yield* eventAmount(event.amount, account.currency);
      const sign = kind === 'CREDIT' ? 1 : -1;
      // Every instalment must be at least one minor unit, or a part would be zero.
      if (!Number.isInteger(instalments) || instalments < 1 || instalments > amount) {
        return yield* Effect.fail(
          new InvalidAmount({
            text: event.amount,
            currency: account.currency,
            reason: `can't be split into ${instalments} instalments of at least one minor unit`,
          }),
        );
      }
      if (instalments > MAX_INSTALMENTS) {
        return yield* Effect.fail(
          new InvalidAmount({
            text: event.amount,
            currency: account.currency,
            reason: `more than ${MAX_INSTALMENTS} instalments`,
          }),
        );
      }
      const parts = split(amount, instalments).map((part, i) => ({
        part,
        id: instalments === 1 ? event.id : `${event.id}-${i + 1}`,
      }));
      yield* this.#idsFree(
        event,
        parts.map((p) => p.id),
      );
      const entries = parts.map(({ part, id }) =>
        this.#ledger.append({
          id,
          account: account.id,
          kind,
          amount: sign * part,
          bookingDay: this.#day,
          valueDay: event.valueDay,
          source: event.id,
        }),
      );
      return { event, status: 'BOOKED', entries } satisfies Applied;
    });
  }

  /** Approve or decline a hold against the available balance at this moment. */
  #authorize(
    event: Extract<Event, { _tag: 'Authorization' }>,
  ): Effect.Effect<Applied, EngineError> {
    return Effect.gen({ self: this }, function* () {
      const account = yield* this.#account(event.account, event.currency);
      const amount = yield* eventAmount(event.amount, account.currency);
      if (this.#authorizations.get(event.authId) !== undefined) {
        return yield* Effect.fail(
          new AuthorizationIdReused({ authId: event.authId, eventId: event.id }),
        );
      }
      const { approved, after } = decide(this.available(account.id), amount);
      this.#authorizations.recordDecision({
        authId: event.authId,
        account: account.id,
        amount,
        day: this.#day,
        approved,
        availableAfter: after,
      });
      const expiry = this.#config.holdExpiryDays;
      if (approved && expiry !== undefined) {
        const on = this.#day + expiry;
        const due = this.#expiringOn.get(on);
        if (due === undefined) this.#expiringOn.set(on, [event.authId]);
        else due.push(event.authId);
      }
      return { event, status: approved ? 'APPROVED' : 'DECLINED', entries: [] } satisfies Applied;
    });
  }

  /** Post a settlement against an open authorization and release its hold. */
  #settle(event: Extract<Event, { _tag: 'Settlement' }>): Effect.Effect<Applied, EngineError> {
    return Effect.gen({ self: this }, function* () {
      const account = yield* this.#account(event.account, event.currency);
      const amount = yield* eventAmount(event.amount, account.currency);
      const auth = yield* this.#authorizations.validateSettlement(event.authId, account.id, amount);
      // Money can't move on a day before the authorization that allowed it existed.
      if (event.valueDay < auth.decidedDay) {
        return yield* Effect.fail(
          new SettlementBeforeAuthorization({
            authId: auth.authId,
            valueDay: event.valueDay,
            decidedDay: auth.decidedDay,
          }),
        );
      }
      yield* this.#idsFree(event, [event.id]);
      const entry = this.#ledger.append({
        id: event.id,
        account: account.id,
        kind: 'SETTLEMENT',
        amount: -amount,
        bookingDay: this.#day,
        valueDay: event.valueDay,
        source: event.id,
      });
      this.#authorizations.recordSettlement(event.authId, amount, this.#day);
      return { event, status: 'SETTLED', entries: [entry] } satisfies Applied;
    });
  }

  /**
   * Undo an earlier credit or debit with an equal and opposite REVERSAL entry.
   * The original stays; the pair nets to zero from the reversal's value day.
   * The target is an entry id, or the id of an event that was split into
   * instalments: then every part is reversed together, one REVERSAL each.
   */
  #reverse(event: Extract<Event, { _tag: 'Reversal' }>): Effect.Effect<Applied, EngineError> {
    return Effect.gen({ self: this }, function* () {
      const account = yield* this.#account(event.account);
      const invalid = (reason: string) =>
        Effect.fail(new ReversalTargetInvalid({ target: event.target, reason }));
      const direct = this.#ledger.find(event.target);
      const targets =
        direct === undefined
          ? this.#ledger
              .forAccount(account.id)
              .filter((e) => e.source === event.target && e.source !== DAY_CLOSE)
          : [direct];
      if (targets.length === 0 || targets.some((t) => t.account !== account.id)) {
        return yield* invalid('no such entry or split event on this account');
      }
      for (const target of targets) {
        if (target.kind !== 'CREDIT' && target.kind !== 'DEBIT') {
          return yield* invalid(`${target.kind} entries are not reversible by an event`);
        }
        // A reversal can't count before the entry it undoes: on the days in between
        // it would be a credit (or debit) with nothing to cancel.
        if (event.valueDay < target.valueDay) {
          return yield* invalid(
            `value Day ${event.valueDay} is before the target's value Day ${target.valueDay}`,
          );
        }
        const earlier = this.#ledger.reversalOf(target.id);
        if (earlier !== undefined) {
          return yield* Effect.fail(new AlreadyReversed({ target: target.id, by: earlier.source }));
        }
      }
      const parts = targets.map((target, i) => ({
        target,
        id: targets.length === 1 ? event.id : `${event.id}-${i + 1}`,
      }));
      yield* this.#idsFree(
        event,
        parts.map((p) => p.id),
      );
      const entries = parts.map(({ target, id }) =>
        this.#ledger.append({
          id,
          account: account.id,
          kind: 'REVERSAL',
          amount: -target.amount,
          bookingDay: this.#day,
          valueDay: event.valueDay,
          source: event.id,
          reverses: target.id,
        }),
      );
      return { event, status: 'REVERSED', entries } satisfies Applied;
    });
  }

  /**
   * Put a back-valued entry on today's exception report, with every authorization
   * decided before it was known, on a day it now counts for, that it would flip.
   */
  #recordBackValue(outcome: EventOutcome): void {
    const control = this.#config.backValueControl;
    const first = outcome.entries[0];
    if (control === undefined || first === undefined) return;
    const { event } = outcome;
    if (first.valueDay >= first.bookingDay) return;
    const amount = outcome.entries.reduce((sum, e) => sum + e.amount, 0);
    const decisions = this.authorizations
      .forAccount(first.account)
      // The report is built as the entry is booked, so every decision that exists
      // now was made without it. Only those on a day it counts for could change.
      .filter((a) => a.decidedDay >= first.valueDay)
      .map((a) => ({
        authId: a.authId,
        decidedDay: a.decidedDay,
        approved: a.status !== 'DECLINED',
        availableAfter: a.availableAfter,
        availableWith: a.availableAfter + amount,
      }))
      .filter((d) => d.approved !== d.availableWith >= 0);
    this.#backValued.push({
      event,
      account: first.account,
      valueDay: first.valueDay,
      bookingDay: first.bookingDay,
      amount,
      ...(event.approval === undefined ? {} : { approval: event.approval }),
      beyondLimit: first.bookingDay - first.valueDay > control.backValueDays,
      checked: control.beyondLimit !== 'ignore',
      decisions,
    });
  }

  /** Close the current processing day and move to the next. */
  closeDay(): DayReport {
    if (this.#closed) throw new Error('window already closed');
    const day = this.#day;
    // Before the accounts close, so their available balance reflects the release.
    this.#expireHolds(day);
    const report: DayReport = {
      day,
      events: this.#outcomes,
      accounts: this.#config.accounts.map((account) => this.#closeAccount(account, day)),
      authorizations: this.#authorizations.all(),
      errors: this.#dayErrors,
      backValued: this.#backValued,
    };
    this.#reports.push(report);
    this.#outcomes = [];
    this.#dayErrors = [];
    this.#backValued = [];
    if (day >= this.#config.lastDay) this.#closed = true;
    else this.#day = day + 1;
    return report;
  }

  /** Release every approved hold whose validity runs out at this close. */
  #expireHolds(today: Day): void {
    for (const authId of this.#expiringOn.get(today) ?? []) {
      if (this.#authorizations.get(authId)?.status === 'APPROVED') {
        this.#authorizations.recordExpiry(authId, today);
      }
    }
    this.#expiringOn.delete(today);
  }

  #closeAccount(account: Account, today: Day): AccountDayReport {
    // Each step runs after every posting that changes what it reads:
    // 1. Fees for earlier days first: they change every later day's balance,
    //    so interest must see them.
    // 2. Interest, then capitalization (last day only). The interest credit is
    //    value-dated today, so it changes today's balance and nothing earlier.
    // 3. Today's own fee last, so on the last day it is tested on the closing
    //    balance including the interest credit. A fee on a negative day can't
    //    change any interest (that day earns 0 either way), so nothing loops.
    // Before the last day nothing posts after step 1, so the order is the same.
    // Days before the earliest one touched since the last close were fully settled
    // then and haven't changed, so the re-check starts there (today if untouched).
    const from = Math.min(this.#touchedFrom.get(account.id) ?? today, today);
    this.#touchedFrom.delete(account.id);
    const fees = this.#assessFees(account, today, from, today - 1);
    const interest = this.#accrueInterest(account, today, from);
    const capitalized =
      today === this.#config.lastDay ? this.#capitalize(account, today) : undefined;
    fees.push(...this.#assessFees(account, today, today, today));
    const restated = this.#restatements(account.id, today, from);
    const closing = this.#ledger.balance(account.id, { valueDay: today });
    const activeHolds = this.#authorizations.activeHolds(account.id);
    return {
      account,
      closing,
      activeHolds,
      available: closing - activeHolds,
      fees,
      interest,
      ...(capitalized === undefined ? {} : { capitalized }),
      restated,
    };
  }

  /** Charge or refund overdraft fees for value days `from`..`to`, booked today. */
  #assessFees(account: Account, today: Day, from: Day, to: Day): Entry[] {
    const booked: Entry[] = [];
    for (let d = from; d <= to; d++) {
      // The day's balance without its own fee: the fee can't justify itself.
      const netFee = this.#ledger.netFees(account.id, d);
      const balance = this.#ledger.closing(account.id, d) - netFee;
      const warranted = balance < 0;

      if (warranted && netFee === 0) {
        const fee = this.#config.overdraftFee[account.currency];
        if (fee === undefined) {
          this.#dayErrors.push({
            error: new OverdraftFeeNotConfigured({
              account: account.id,
              currency: account.currency,
              valueDay: d,
            }),
          });
          continue;
        }
        booked.push(
          this.#ledger.append({
            id: `FEE:${account.id}:value-day-${d}:booked-day-${today}`,
            account: account.id,
            kind: 'FEE',
            amount: -fee,
            bookingDay: today,
            valueDay: d,
            source: DAY_CLOSE,
          }),
        );
      } else if (!warranted && netFee !== 0) {
        const lastFee = this.#ledger
          .forAccount(account.id)
          .findLast((e) => e.kind === 'FEE' && e.valueDay === d);
        booked.push(
          this.#ledger.append({
            id: `FEE-REVERSAL:${account.id}:value-day-${d}:booked-day-${today}`,
            account: account.id,
            kind: 'FEE_REVERSAL',
            amount: -netFee,
            bookingDay: today,
            valueDay: d,
            source: DAY_CLOSE,
            ...(lastFee === undefined ? {} : { reverses: lastFee.id }),
          }),
        );
      }
    }
    return booked;
  }

  /** Interest owed for one value day on its current (restated) closing balance. Positive balances only. */
  #interestFor(account: AccountId, valueDay: Day): Minor {
    const closing = this.#ledger.balance(account, { valueDay });
    if (closing <= 0) return 0;
    const { numerator, denominator } = this.#config.dailyInterest;
    return mulDivRoundHalfUp(closing, numerator, denominator);
  }

  #interestRecordedFor(account: AccountId, forDay: Day): Minor {
    return this.#interestByDay.get(account)?.get(forDay) ?? 0;
  }

  #interestTotal(account: AccountId): Minor {
    let total = 0;
    for (const amount of this.#interestByDay.get(account)?.values() ?? []) total += amount;
    return total;
  }

  #accrueInterest(account: Account, today: Day, from: Day): InterestRecord[] {
    const recorded: InterestRecord[] = [];
    const record = (r: InterestRecord): void => {
      const frozen = Object.freeze(r);
      this.#interest.push(frozen);
      let days = this.#interestByDay.get(r.account);
      if (days === undefined) {
        days = new Map();
        this.#interestByDay.set(r.account, days);
      }
      days.set(r.forDay, (days.get(r.forDay) ?? 0) + r.amount);
      recorded.push(frozen);
    };
    // Past days first: a back-valued entry may have changed what they earned.
    for (let d = from; d < today; d++) {
      const delta = this.#interestFor(account.id, d) - this.#interestRecordedFor(account.id, d);
      if (delta !== 0) {
        record({
          account: account.id,
          kind: 'ADJUSTMENT',
          forDay: d,
          bookingDay: today,
          amount: delta,
        });
      }
    }
    // Today's accrual is recorded even when zero, so every day shows one.
    record({
      account: account.id,
      kind: 'ACCRUAL',
      forDay: today,
      bookingDay: today,
      amount: this.#interestFor(account.id, today),
    });
    return recorded;
  }

  #capitalize(account: Account, today: Day): Entry | undefined {
    const total = this.#interestTotal(account.id);
    // The spec's rule: the capitalized total is exactly the sum of the rounded
    // daily accruals. Adjustments make this hold by construction, so there is
    // never a remainder to discard. If it ever fails, that is a bug: stop.
    let expected = 0;
    for (let d = FIRST_DAY; d <= today; d++) expected += this.#interestFor(account.id, d);
    if (total !== expected) {
      throw new Error(`interest journal ${total} != daily accruals ${expected} for ${account.id}`);
    }
    if (total === 0) return undefined;
    return this.#ledger.append({
      id: `INTEREST:${account.id}:day-${today}`,
      account: account.id,
      kind: 'INTEREST',
      amount: total,
      bookingDay: today,
      valueDay: today,
      source: DAY_CLOSE,
    });
  }

  #restatements(account: AccountId, today: Day, from: Day): Restatement[] {
    let reported = this.#reported.get(account);
    if (reported === undefined) {
      reported = new Map();
      this.#reported.set(account, reported);
    }
    const restated: Restatement[] = [];
    // Net fees on days before `from` (running total), to show each day before fees.
    let fees = 0;
    for (let d = FIRST_DAY; d < from; d++) fees += this.#ledger.netFees(account, d);
    for (let d = from; d <= today; d++) {
      fees += this.#ledger.netFees(account, d);
      const after = this.#ledger.balance(account, { valueDay: d });
      const before = reported.get(d);
      if (before !== undefined && before !== after) {
        restated.push({ valueDay: d, before, after, beforeFees: after - fees });
      }
      reported.set(d, after);
    }
    return restated;
  }
}

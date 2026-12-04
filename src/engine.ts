// The engine: applies events in arrival order and closes each processing day.
//
// Processing days only move forward. An event for a later day first closes
// every day in between. An event for a day already closed (E10) is a late
// arrival: it is booked on the current day and keeps its value date, so it
// restates the past like any other back-valued entry.
//
// Day close, for each account:
//   Fees. Walk every value day from Day 1 to today. A day is fee-worthy when
//   its closing balance, not counting its own fee, is negative. Charge a
//   missing fee, or reverse a fee that is no longer warranted, as a new entry
//   booked today and value-dated to that day. Walking in order matters: a fee
//   lowers the balance of every later day.
//
//   Interest. For each past day, recompute the accrual on the restated closing
//   balance and record the difference as an adjustment. Then record today's
//   accrual. Accruals live in their own append-only journal; they are not
//   money in the account until capitalized.
//
//   Capitalization, on the last day only: credit the sum of every accrual
//   and adjustment as one INTEREST entry.
//
//   Restatements. List every past day whose closing balance differs from the
//   one we last reported, so the output shows what a late entry changed.

import { Effect, Result } from 'effect';
import { type Authorization, AuthorizationBook, decide } from './authorizations.ts';
import {
  AlreadyReversed,
  BackValueNotApproved,
  CurrencyMismatch,
  type LedgerError,
  OutsideWindow,
  OverdraftFeeNotConfigured,
  ReversalTargetInvalid,
  UnknownAccount,
  ValueDateInFuture,
} from './errors.ts';
import type { Approval, Event } from './events.ts';
import { type Account, type AccountId, type Day, type Entry, FIRST_DAY, Ledger } from './ledger.ts';
import {
  type Currency,
  divRoundHalfUp,
  type InvalidAmount,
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
   * How many days back an entry may be value-dated. Older value days are a
   * locked period: an entry asking for one is booked on the earliest open day
   * instead, with the day it asked for kept on the entry. Locked days never
   * change, so each close only re-checks the open days. Unset: nothing locks.
   */
  readonly backValueHorizon?: number;
  /**
   * The back-valuation control. Entries value-dated more than `approvalBeyondDays`
   * before their booking day need a second approval (`event.approval`).
   * 'enforce' rejects them without one; 'report' books them and flags them.
   * Either way each back-valued entry goes on the day's exception report, with
   * the authorization decisions it would have changed. Unset: no control.
   */
  readonly backValueControl?: {
    readonly approvalBeyondDays: number;
    readonly mode: 'enforce' | 'report';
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
  readonly requestedValueDay: Day;
  readonly valueDay: Day;
  readonly bookingDay: Day;
  /** Net amount of the event's entries. */
  readonly amount: Minor;
  /** Undefined: booked without a second approval (only possible in 'report' mode). */
  readonly approval?: Approval;
  readonly needsApproval: boolean;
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
}

type Applied = Omit<EventOutcome, 'late'>;

export interface Restatement {
  readonly valueDay: Day;
  /** Closing balance we reported for this day at an earlier close. */
  readonly before: Minor;
  readonly after: Minor;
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

export interface DayReport {
  readonly day: Day;
  readonly events: ReadonlyArray<EventOutcome>;
  readonly accounts: ReadonlyArray<AccountDayReport>;
  readonly authorizations: ReadonlyArray<Authorization>;
  readonly errors: ReadonlyArray<EngineError>;
  /** Back-valuation exception report: every back-valued entry booked this day. */
  readonly backValued: ReadonlyArray<BackValueException>;
}

export class Engine {
  readonly ledger = new Ledger();
  readonly authorizations = new AuthorizationBook();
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
  #dayErrors: EngineError[] = [];
  #backValued: BackValueException[] = [];

  constructor(config: EngineConfig) {
    this.#config = config;
    this.#accounts = new Map(config.accounts.map((a) => [a.id, a]));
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
      if (event.day < FIRST_DAY || event.day > this.#config.lastDay) {
        return yield* this.#reject(event, new OutsideWindow({ eventId: event.id, day: event.day }));
      }
      while (!this.#closed && this.#day < event.day) this.closeDay();
      if (this.#closed) throw new Error('window already closed');
      const late = event.day < this.#day;
      const applied = yield* Effect.result(this.#apply(event));
      if (Result.isFailure(applied)) return yield* this.#reject(event, applied.failure, late);
      const outcome: EventOutcome = { ...applied.success, late };
      this.#outcomes.push(outcome);
      this.#recordBackValue(outcome);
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
      this.ledger.balance(account, { valueDay: this.#day }) -
      this.authorizations.activeHolds(account)
    );
  }

  #reject(event: Event, error: EngineError, late = false): Effect.Effect<never, EngineError> {
    this.#outcomes.push({ event, status: 'REJECTED', late, entries: [], error });
    this.#dayErrors.push(error);
    return Effect.fail(error);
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

  /** Earliest value day still open for entries booked on `today`. */
  firstOpenDay(today: Day = this.#day): Day {
    const horizon = this.#config.backValueHorizon;
    return horizon === undefined ? FIRST_DAY : Math.max(FIRST_DAY, today - horizon);
  }

  /** The value day an event's entries are booked with, moved out of a locked period if needed. */
  #valueDating(event: Event): { valueDay: Day; requestedValueDay?: Day } {
    const open = this.firstOpenDay();
    return event.valueDay >= open
      ? { valueDay: event.valueDay }
      : { valueDay: open, requestedValueDay: event.valueDay };
  }

  #apply(event: Event): Effect.Effect<Applied, EngineError> {
    const bookingDay = this.#day;
    if (event.valueDay > bookingDay) {
      return Effect.fail(
        new ValueDateInFuture({ eventId: event.id, valueDay: event.valueDay, bookingDay }),
      );
    }
    const control = this.#config.backValueControl;
    if (
      control?.mode === 'enforce' &&
      event._tag !== 'Authorization' &&
      bookingDay - event.valueDay > control.approvalBeyondDays &&
      event.approval === undefined
    ) {
      return Effect.fail(
        new BackValueNotApproved({ eventId: event.id, valueDay: event.valueDay, bookingDay }),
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
      const amount = yield* Effect.fromResult(parse(event.amount, account.currency));
      const sign = kind === 'CREDIT' ? 1 : -1;
      const parts = split(amount, instalments);
      const entries = parts.map((part, i) =>
        this.ledger.append({
          id: parts.length === 1 ? event.id : `${event.id}-${i + 1}`,
          account: account.id,
          kind,
          amount: sign * part,
          bookingDay: this.#day,
          ...this.#valueDating(event),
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
      const amount = yield* Effect.fromResult(parse(event.amount, account.currency));
      const { approved, after } = decide(this.available(account.id), amount);
      this.authorizations.recordDecision({
        authId: event.authId,
        account: account.id,
        amount,
        day: this.#day,
        approved,
        availableAfter: after,
        atLedgerSeq: this.ledger.entries.length,
      });
      return { event, status: approved ? 'APPROVED' : 'DECLINED', entries: [] } satisfies Applied;
    });
  }

  /** Post a settlement against an open authorization and release its hold. */
  #settle(event: Extract<Event, { _tag: 'Settlement' }>): Effect.Effect<Applied, EngineError> {
    return Effect.gen({ self: this }, function* () {
      const account = yield* this.#account(event.account, event.currency);
      const amount = yield* Effect.fromResult(parse(event.amount, account.currency));
      yield* this.authorizations.validateSettlement(event.authId, account.id, amount);
      const entry = this.ledger.append({
        id: event.id,
        account: account.id,
        kind: 'SETTLEMENT',
        amount: -amount,
        bookingDay: this.#day,
        ...this.#valueDating(event),
        source: event.id,
      });
      this.authorizations.recordSettlement(event.authId, amount, this.#day);
      return { event, status: 'SETTLED', entries: [entry] } satisfies Applied;
    });
  }

  /**
   * Undo an earlier credit or debit with an equal and opposite REVERSAL entry.
   * The original entry stays; the pair nets to zero from the reversal's value day.
   */
  #reverse(event: Extract<Event, { _tag: 'Reversal' }>): Effect.Effect<Applied, EngineError> {
    return Effect.gen({ self: this }, function* () {
      const account = yield* this.#account(event.account);
      const target = this.ledger.find(event.target);
      if (target?.account !== account.id) {
        return yield* Effect.fail(
          new ReversalTargetInvalid({ target: event.target, reason: 'no such entry on account' }),
        );
      }
      if (target.kind !== 'CREDIT' && target.kind !== 'DEBIT') {
        return yield* Effect.fail(
          new ReversalTargetInvalid({
            target: event.target,
            reason: `${target.kind} entries are not reversible by an event`,
          }),
        );
      }
      // A reversal can't count before the entry it undoes: on the days in between
      // it would be a credit (or debit) with nothing to cancel.
      const dating = this.#valueDating(event);
      if (dating.valueDay < target.valueDay) {
        return yield* Effect.fail(
          new ReversalTargetInvalid({
            target: event.target,
            reason: `value Day ${dating.valueDay} is before the target's value Day ${target.valueDay}`,
          }),
        );
      }
      const earlier = this.ledger.reversalOf(target.id);
      if (earlier !== undefined) {
        return yield* Effect.fail(new AlreadyReversed({ target: target.id, by: earlier.source }));
      }
      const entry = this.ledger.append({
        id: event.id,
        account: account.id,
        kind: 'REVERSAL',
        amount: -target.amount,
        bookingDay: this.#day,
        ...dating,
        source: event.id,
        reverses: target.id,
      });
      return { event, status: 'REVERSED', entries: [entry] } satisfies Applied;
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
    if (event.valueDay >= first.bookingDay) return;
    const amount = outcome.entries.reduce((sum, e) => sum + e.amount, 0);
    const decisions = this.authorizations
      .all()
      .filter(
        (a) =>
          a.account === first.account &&
          a.decidedAtSeq <= first.seq &&
          a.decidedDay >= first.valueDay,
      )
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
      requestedValueDay: event.valueDay,
      valueDay: first.valueDay,
      bookingDay: first.bookingDay,
      amount,
      ...(event.approval === undefined ? {} : { approval: event.approval }),
      needsApproval: first.bookingDay - event.valueDay > control.approvalBeyondDays,
      decisions,
    });
  }

  /** Close the current processing day and move to the next. */
  closeDay(): DayReport {
    if (this.#closed) throw new Error('window already closed');
    const day = this.#day;
    const report: DayReport = {
      day,
      events: this.#outcomes,
      accounts: this.#config.accounts.map((account) => this.#closeAccount(account, day)),
      authorizations: this.authorizations.all(),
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
    // Only open days are re-checked: nothing can land in a locked one.
    const open = this.firstOpenDay(today);
    const fees = this.#assessFees(account, today, open, today - 1);
    const interest = this.#accrueInterest(account, today);
    const capitalized =
      today === this.#config.lastDay ? this.#capitalize(account, today) : undefined;
    fees.push(...this.#assessFees(account, today, today, today));
    const restated = this.#restatements(account.id, today);
    const closing = this.ledger.balance(account.id, { valueDay: today });
    const activeHolds = this.authorizations.activeHolds(account.id);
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
      const netFee = this.ledger.netFees(account.id, d);
      const balance = this.ledger.closing(account.id, d) - netFee;
      const warranted = balance < 0;

      if (warranted && netFee === 0) {
        const fee = this.#config.overdraftFee[account.currency];
        if (fee === undefined) {
          this.#dayErrors.push(
            new OverdraftFeeNotConfigured({
              account: account.id,
              currency: account.currency,
              valueDay: d,
            }),
          );
          continue;
        }
        booked.push(
          this.ledger.append({
            id: `FEE:${account.id}:value-day-${d}:booked-day-${today}`,
            account: account.id,
            kind: 'FEE',
            amount: -fee,
            bookingDay: today,
            valueDay: d,
            source: 'day-close',
          }),
        );
      } else if (!warranted && netFee !== 0) {
        const lastFee = this.ledger
          .forAccount(account.id)
          .findLast((e) => e.kind === 'FEE' && e.valueDay === d);
        booked.push(
          this.ledger.append({
            id: `FEE-REVERSAL:${account.id}:value-day-${d}:booked-day-${today}`,
            account: account.id,
            kind: 'FEE_REVERSAL',
            amount: -netFee,
            bookingDay: today,
            valueDay: d,
            source: 'day-close',
            ...(lastFee === undefined ? {} : { reverses: lastFee.id }),
          }),
        );
      }
    }
    return booked;
  }

  /** Interest owed for one value day on its current (restated) closing balance. Positive balances only. */
  dailyInterest(account: AccountId, valueDay: Day): Minor {
    const closing = this.ledger.balance(account, { valueDay });
    if (closing <= 0) return 0;
    const { numerator, denominator } = this.#config.dailyInterest;
    return divRoundHalfUp(closing * numerator, denominator);
  }

  #interestRecordedFor(account: AccountId, forDay: Day): Minor {
    return this.#interestByDay.get(account)?.get(forDay) ?? 0;
  }

  #interestTotal(account: AccountId): Minor {
    let total = 0;
    for (const amount of this.#interestByDay.get(account)?.values() ?? []) total += amount;
    return total;
  }

  #accrueInterest(account: Account, today: Day): InterestRecord[] {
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
    for (let d = this.firstOpenDay(today); d < today; d++) {
      const delta = this.dailyInterest(account.id, d) - this.#interestRecordedFor(account.id, d);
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
      amount: this.dailyInterest(account.id, today),
    });
    return recorded;
  }

  #capitalize(account: Account, today: Day): Entry | undefined {
    const total = this.#interestTotal(account.id);
    // The spec's rule: the capitalized total is exactly the sum of the rounded
    // daily accruals. Adjustments make this hold by construction, so there is
    // never a remainder to discard. If it ever fails, that is a bug: stop.
    let expected = 0;
    for (let d = FIRST_DAY; d <= today; d++) expected += this.dailyInterest(account.id, d);
    if (total !== expected) {
      throw new Error(`interest journal ${total} != daily accruals ${expected} for ${account.id}`);
    }
    if (total === 0) return undefined;
    return this.ledger.append({
      id: `INTEREST:${account.id}:day-${today}`,
      account: account.id,
      kind: 'INTEREST',
      amount: total,
      bookingDay: today,
      valueDay: today,
      source: 'day-close',
    });
  }

  #restatements(account: AccountId, today: Day): Restatement[] {
    let reported = this.#reported.get(account);
    if (reported === undefined) {
      reported = new Map();
      this.#reported.set(account, reported);
    }
    const restated: Restatement[] = [];
    // Locked days can't have changed since they were last reported.
    for (let d = this.firstOpenDay(today); d <= today; d++) {
      const after = this.ledger.balance(account, { valueDay: d });
      const before = reported.get(d);
      if (before !== undefined && before !== after) restated.push({ valueDay: d, before, after });
      reported.set(d, after);
    }
    return restated;
  }
}

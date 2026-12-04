// The engine: applies events in arrival order and closes each processing day.
//
// Processing days only move forward. An event for a later day first closes
// every day in between. An event for a day already closed (E10) is a late
// arrival: it is booked on the current day and keeps its value date, so it
// restates the past like any other back-valued entry.

import { Effect, Result } from 'effect';
import {
  CurrencyMismatch,
  type LedgerError,
  OutsideWindow,
  UnknownAccount,
  ValueDateInFuture,
} from './errors.ts';
import type { Event } from './events.ts';
import { type Account, type AccountId, type Day, type Entry, FIRST_DAY, Ledger } from './ledger.ts';
import { type Currency, type InvalidAmount, type Minor, parse, split } from './money.ts';

export interface EngineConfig {
  readonly accounts: ReadonlyArray<Account>;
  readonly lastDay: Day;
}

export type EngineError = LedgerError | InvalidAmount;

export type EventStatus = 'BOOKED' | 'REJECTED';

export interface EventOutcome {
  readonly event: Event;
  readonly status: EventStatus;
  /** True when the event arrived after its own day had closed. */
  readonly late: boolean;
  readonly entries: ReadonlyArray<Entry>;
  readonly error?: EngineError;
  readonly detail?: string;
}

type Applied = Omit<EventOutcome, 'late'>;

export interface AccountDayReport {
  readonly account: Account;
  readonly closing: Minor;
}

export interface DayReport {
  readonly day: Day;
  readonly events: ReadonlyArray<EventOutcome>;
  readonly accounts: ReadonlyArray<AccountDayReport>;
  readonly errors: ReadonlyArray<EngineError>;
}

export class Engine {
  readonly ledger = new Ledger();
  readonly #config: EngineConfig;
  readonly #accounts: ReadonlyMap<AccountId, Account>;
  readonly #reports: DayReport[] = [];
  #day: Day = FIRST_DAY;
  #closed = false;
  #outcomes: EventOutcome[] = [];
  #dayErrors: EngineError[] = [];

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

  #apply(event: Event): Effect.Effect<Applied, EngineError> {
    const bookingDay = this.#day;
    if (event.valueDay > bookingDay) {
      return Effect.fail(
        new ValueDateInFuture({ eventId: event.id, valueDay: event.valueDay, bookingDay }),
      );
    }
    switch (event._tag) {
      case 'Credit':
        return this.#post(event, 'CREDIT', event.instalments ?? 1);
      case 'Debit':
        return this.#post(event, 'DEBIT', 1);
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
          valueDay: event.valueDay,
          source: event.id,
        }),
      );
      return { event, status: 'BOOKED', entries } satisfies Applied;
    });
  }

  /** Close the current processing day and move to the next. */
  closeDay(): DayReport {
    if (this.#closed) throw new Error('window already closed');
    const day = this.#day;
    const report: DayReport = {
      day,
      events: this.#outcomes,
      accounts: this.#config.accounts.map((account) => ({
        account,
        closing: this.ledger.balance(account.id, { valueDay: day }),
      })),
      errors: this.#dayErrors,
    };
    this.#reports.push(report);
    this.#outcomes = [];
    this.#dayErrors = [];
    if (day >= this.#config.lastDay) this.#closed = true;
    else this.#day = day + 1;
    return report;
  }
}

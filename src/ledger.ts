// The append-only ledger.
//
// Every movement of money is an Entry with two dates:
// - bookingDay: the processing day on which we learned of it and wrote it down.
// - valueDay:   the day it counts for, economically. Balances are value-dated.
//
// Entries are frozen on append and there is no update or delete. A correction
// is always a new entry (a reversal, a fee reversal, an interest adjustment).
// Balances are derived, never edited: each account keeps a running closing
// balance per value day, and every entry adds its amount from its value day
// onward. So a late entry restates every later day by exactly its own amount,
// and the totals always equal the sum of the entries (a property test checks it).
//
// Because each entry also carries its booking day, any past view can be
// reproduced: "Day 2's balance as we knew it at the end of Day 4" is just a
// filter on bookingDay <= 4.

import type { Currency, Minor } from './money.ts';

/** A processing day in the window, from Day 1 to the configured last day. */
export type Day = number;
export const FIRST_DAY: Day = 1;

export type AccountId = string;

export interface Account {
  readonly id: AccountId;
  readonly currency: Currency;
}

export type EntryKind =
  | 'CREDIT'
  | 'DEBIT'
  | 'SETTLEMENT' // money leaving for a settled card authorization
  | 'REVERSAL' // undoes an earlier CREDIT or DEBIT
  | 'FEE' // overdraft fee
  | 'FEE_REVERSAL' // refund of an overdraft fee no longer warranted
  | 'INTEREST'; // capitalized interest

export interface Entry {
  /** Position in the ledger: the order entries were appended. */
  readonly seq: number;
  readonly id: string;
  readonly account: AccountId;
  readonly kind: EntryKind;
  /** Signed minor units: credits positive, debits negative. */
  readonly amount: Minor;
  readonly bookingDay: Day;
  readonly valueDay: Day;
  /** The input event that caused this entry, or the day-close process. */
  readonly source: string;
  /** For REVERSAL and FEE_REVERSAL: the id of the entry being undone. */
  readonly reverses?: string;
}

export interface BalanceQuery {
  /** Include entries whose value day is on or before this day. */
  readonly valueDay: Day;
  /** Include only entries booked on or before this day. Default: everything booked so far. */
  readonly asOfDay?: Day;
  /**
   * Leave out entries matching this predicate. With `asOfDay` or `exclude` set,
   * the balance is summed from the entries (for past views, audits and tests);
   * otherwise it comes from the per-day totals.
   */
  readonly exclude?: (entry: Entry) => boolean;
}

export class Ledger {
  readonly #entries: Entry[] = [];
  // Indexes over the same frozen entries. They only ever grow, like the ledger.
  readonly #byId = new Map<string, Entry>();
  readonly #byAccount = new Map<AccountId, Entry[]>();
  readonly #reversalOf = new Map<string, Entry>();
  /**
   * Checkpoints: each account's closing balance per value day, kept current as
   * entries arrive. A back-valued entry adds its amount to its value day and
   * every later day, the same delta a recomputation would find. So a balance
   * query is a lookup, not a sum over every entry. Index 0 is unused.
   */
  readonly #closing = new Map<AccountId, Minor[]>();
  /** Net overdraft fees (fees minus fee refunds) per account and value day. */
  readonly #netFees = new Map<AccountId, Map<Day, Minor>>();

  /** The only write operation. Throws on programming errors: these are bugs, not business outcomes. */
  append(entry: Omit<Entry, 'seq'>): Entry {
    if (this.#byId.has(entry.id)) throw new Error(`duplicate entry id ${entry.id}`);
    if (!Number.isSafeInteger(entry.amount) || entry.amount === 0) {
      throw new RangeError(
        `entry ${entry.id} needs a non-zero integer amount, got ${entry.amount}`,
      );
    }
    if (entry.valueDay > entry.bookingDay) {
      // Forward-dated entries are out of scope (see AMBIGUITIES.md).
      throw new RangeError(`entry ${entry.id} is value-dated after its booking day`);
    }
    const stored = Object.freeze({ ...entry, seq: this.#entries.length });
    this.#entries.push(stored);
    this.#byId.set(stored.id, stored);
    const own = this.#byAccount.get(stored.account);
    if (own === undefined) this.#byAccount.set(stored.account, [stored]);
    else own.push(stored);
    if (stored.kind === 'REVERSAL' && stored.reverses !== undefined) {
      this.#reversalOf.set(stored.reverses, stored);
    }
    this.#checkpoint(stored);
    return stored;
  }

  #checkpoint(entry: Entry): void {
    let days = this.#closing.get(entry.account);
    if (days === undefined) {
      days = [0];
      this.#closing.set(entry.account, days);
    }
    // Carry the last known closing forward to cover the entry's value day.
    while (days.length <= entry.valueDay) days.push(days.at(-1) ?? 0);
    for (let d = entry.valueDay; d < days.length; d++) days[d] = (days[d] ?? 0) + entry.amount;
    if (entry.kind === 'FEE' || entry.kind === 'FEE_REVERSAL') {
      let fees = this.#netFees.get(entry.account);
      if (fees === undefined) {
        fees = new Map();
        this.#netFees.set(entry.account, fees);
      }
      fees.set(entry.valueDay, (fees.get(entry.valueDay) ?? 0) + entry.amount);
    }
  }

  /** Closing balance for a value day from the checkpoints: everything booked so far. */
  closing(account: AccountId, valueDay: Day): Minor {
    const days = this.#closing.get(account);
    if (days === undefined || valueDay < 1) return 0;
    return days[Math.min(valueDay, days.length - 1)] ?? 0;
  }

  /** Net overdraft fees value-dated on this day: fees charged minus fees refunded. */
  netFees(account: AccountId, valueDay: Day): Minor {
    return this.#netFees.get(account)?.get(valueDay) ?? 0;
  }

  get entries(): ReadonlyArray<Entry> {
    return this.#entries;
  }

  find(id: string): Entry | undefined {
    return this.#byId.get(id);
  }

  /** The REVERSAL entry that undoes `id`, if any. */
  reversalOf(id: string): Entry | undefined {
    return this.#reversalOf.get(id);
  }

  /** One account's entries in ledger order. A live, read-only view. */
  forAccount(account: AccountId): ReadonlyArray<Entry> {
    return this.#byAccount.get(account) ?? [];
  }

  /** Closing ledger balance for a value day, optionally as known on an earlier booking day. */
  balance(account: AccountId, query: BalanceQuery): Minor {
    const { valueDay, asOfDay = Number.POSITIVE_INFINITY, exclude } = query;
    // The common question, "as known now", is answered by the checkpoints.
    // Past views (asOfDay) and exclusions still sum the entries.
    if (asOfDay === Number.POSITIVE_INFINITY && exclude === undefined) {
      return this.closing(account, valueDay);
    }
    let total = 0;
    for (const e of this.forAccount(account)) {
      if (e.valueDay > valueDay || e.bookingDay > asOfDay) continue;
      if (exclude?.(e) === true) continue;
      total += e.amount;
    }
    return total;
  }
}

# Ledger core: architecture and trade-offs

The core keeps two append-only logs: ledger entries, and authorization records. Every entry carries a booking day (when the ledger learned of it) and a value day (the day it counts for). Balances are never edited. Each account keeps a closing balance per value day, and every entry adds its amount from its value day forward. A back-valued entry therefore restates later days by a delta, the way core banking systems keep value-dated balances (Temenos T24's `ACCT.ACTIVITY` is the same idea). Holds live in the authorization log, not the ledger. Fees and interest are worked out at each day's close, and corrections are always new entries. Measured numbers below come from `pnpm scale`: synthetic accounts with 10 events a day, 5% of them back-valued.

## 1. Append-only at 100× volume

**What broke first was not append-only. It was reads that ignored account boundaries.** In the first version, every balance, interest lookup and authorization lookup scanned _every account's_ records, so cost grew with total volume squared.

| Load (events)                                   | First version                 | Indexed by account, balances kept as deltas |
| :---------------------------------------------- | :---------------------------- | :------------------------------------------ |
| 100 accounts × 6 days (6,000)                   | 3.1 s                         | 0.2 s                                       |
| 100 accounts × 30 days (30,000)                 | 220.7 s                       | 0.7 s                                       |
| 1,000 accounts × 6 days (60,000, the 100× case) | > 53 min (stopped unfinished) | 1.5 s                                       |

Three changes fixed it, and each is how a core banking system already works:

- **Partition by account.** Accounts never interact, so every read is per account.
- **Keep value-dated balances as deltas.** A balance query becomes a lookup.
- **Re-check from the earliest value day touched.** Each close re-checks fees, interest and restatements only from the earliest value day an event touched since the last close. An untouched account costs one day per close, not its history.

Run time is now linear, at about 24 µs per event at 6 days and at 90.

**Where state accumulates.** Everything is kept, by design. The question that matters is which state a _new operation_ still has to read:

| State                                   | Read by new operations?                                                                                       | Natural cut                                                               |
| :-------------------------------------- | :------------------------------------------------------------------------------------------------------------ | :------------------------------------------------------------------------ |
| Ledger entries                          | Only by a reversal looking up its target, and a fee refund finding its fee. Balances read the per-day totals. | The last interest capitalization, but no earlier than the reversal window |
| Per-day balances                        | Yes, for open value days                                                                                      | The same: collapse older days into one opening balance                    |
| Interest journal                        | Until it is capitalized                                                                                       | Capitalization                                                            |
| Authorization log                       | Open holds; finished ones only within the late-presentment and back-value windows                             | When the last of those windows closes                                     |
| Idempotency map (one hash per event id) | **By every incoming event**                                                                                   | A retention window: 7 days here                                           |
| Day reports                             | Never: output only                                                                                            | Immediately                                                               |

**The cheapest structural change that defers the problem: one cut day, and storage partitioned by period.** The cut day is the earliest of:

- the last capitalization;
- today minus the back-value limit;
- today minus the late-presentment window;
- today minus the reversal window;
- today minus the idempotency retention.

Everything older is cold. In a database that means period partitions: open ones indexed and hot, closed ones archived, with each account's opening balance carried forward. An operation that would need to read below the cut is refused as too old, or routed to operations.

The engine already enforces this for the one store every event reads. Events dated before the idempotency cut are refused (`EventTooOld`), and that check runs _before_ the resend check. So the answer is the same whether an old id is still remembered or already archived, which is what makes archiving below the cut safe.

**What breaks next:** the close still visits every account every day, dormant ones included (one zero-interest record each). That is per-close work proportional to the number of accounts, not to activity, and it is the next thing to fix once state is bounded.

## 2. Value-dated entries in a UAE-licensed bank

A back-valued entry changes days the customer, the regulator and the bank's own books have already seen.

- **Customer-facing restatement.** The CBUAE Consumer Protection Regulation and Standards require fees to be disclosed up front and not unreasonable, and original statements to be free of charge. A fee charged and later refunded, or interest recalculated three days back, has to be explainable from the records. This design keeps it explainable: the original entries stay, and each refund or adjustment is its own dated entry.
- **Tax.** Explicit fees are standard-rated for VAT at 5%; margin income such as interest is exempt. So a fee refund also needs a matching VAT adjustment.
- **Books and returns.** Entries value-dated into a period already reported (prudential returns, the general ledger close) need a correction in the current period, not a silent change to the past. Real cores lock the past at the last interest payout: Finacle and FLEXCUBE post recomputed interest for a paid period as a current-period adjustment.
- **Fraud and AML.** Back-dating is a manipulation tool: avoiding a fee, earning interest on money that wasn't there, or blurring the timeline transaction monitoring relies on. The insider case is the hardest to see.
- **Decisions made on a wrong balance.** Restating money doesn't restate decisions. In the stream, Auth-B was declined against a balance that only existed because of an entry later reversed. The decline was already sent, and no reversal recalls it. That is the deliberately failing test.

**The control I would add before going live, and have built:** a back-value limit with maker-checker approval, and a daily back-valuation exception report.

- It follows Oracle FLEXCUBE's "Back Value Days" parameter. Within the limit an entry posts normally. Beyond it, it needs a second approver and a reason code (bank error, customer dispute, late presentment, operational correction), and without one the bank's chosen action applies: _error_ (block it), _override_ (post it and log the override) or _ignore_. The value date is never moved.
- The exception report lists every back-valued entry with its approval status. It also lists the authorization decisions the entry would have flipped, had it been known when they were made.
- On the spec's stream (limit 0, override mode) it flags the three back-valued events. It also surfaces two decisions: Auth-B (declined, would have been approved), and a case nothing else had flagged. **Auth-A was approved against money that, once a later entry was known, was not there, and then settled.** That is credit exposure for the bank, found by the control rather than by a customer complaint.
- The reason code is also what fee policy needs. Today a reversal refunds the fees it caused, whatever the cause. With the code, a bank error could refund automatically while a chargeback goes to review.

## 3. Authorization lifecycle

An authorization in this model is APPROVED (holding funds), DECLINED, SETTLED or EXPIRED. Every way it can end other than a settlement that matches its hold:

| How it ends                                                      | Real-world scenario                                            | What the model does                                       | Behaviour I would mandate                                                                                                            |
| :--------------------------------------------------------------- | :------------------------------------------------------------- | :-------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------- |
| **Declined**                                                     | Insufficient funds (Auth-B)                                    | No hold; status only, not an error                        | Final. If the balance it was decided on is later restated, flag it for review (built: the control report). Never re-decide silently. |
| **Settled for less than the hold**                               | Tip adjustment, split shipment (Auth-A: 185 of 200)            | Posts the settlement, releases the whole hold             | Follow the card network's message: release the rest on a final clearing, keep it open on a multi-clearing one.                       |
| **Expired**                                                      | The merchant never presents (hotel or fuel pre-authorizations) | Released at the close of decision day + 7; status EXPIRED | Expiry per network and authorization type (Visa 5–30 days, Mastercard 7 or 30), not one number.                                      |
| **Settled after expiry**                                         | Late presentment                                               | Posted anyway, flagged; no hold left to release           | Post it, because the issuer generally still owes the network, and route it to review for lost dispute rights.                        |
| **Settlement above the hold**                                    | Tips, fuel                                                     | Rejected; the authorization stays open until expiry       | Accept within a per-merchant-category tolerance, flag anything above it.                                                             |
| **Settlement to another account, or an authorization id reused** | Data errors                                                    | Rejected with typed errors                                | An exceptions queue, never a silent post.                                                                                            |
| **Merchant cancels**                                             | Order cancelled before clearing                                | Not modelled; the hold waits for expiry                   | An authorization-reversal message that releases the hold at once.                                                                    |

A settlement that references no authorization at all (Auth-Z) is rejected and nothing posts, which is right for the customer account. In production the issuer may still owe the network for a presented transaction, so it belongs in a suspense account for investigation, not in the bin.

## 4. What I cut, and why

Each cut kept the core small enough to reason about exactly. The production risk each one defers:

| Cut                                                                                 | Production risk deferred                                                                         |
| :---------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------- |
| Double-entry: no bank-side legs (fee income, interest expense, settlement clearing) | The ledger can't be reconciled against the general ledger, and a missing leg goes unnoticed      |
| Suspense account for settlements with no authorization                              | Money owed to the card network goes unrecorded                                                   |
| Merchant cancellation and settlement tolerance                                      | Holds linger up to 7 days after a cancelled order; legitimate tips and fuel top-ups are rejected |
| Reversal reason codes driving fee policy                                            | Every reversal refunds its fees, including ones a bank would keep after a customer chargeback    |
| Archiving below the cut (rule enforced, nothing dropped)                            | Memory grows with history until a real store archives by period                                  |
| Persistence, concurrency and a single writer per account                            | No crash recovery; correctness under parallel posting is unproven                                |
| FX and per-currency fees (a negative BHD account is reported, not charged)          | A gap in the fee schedule for non-AED accounts                                                   |
| Overdraft limits and pending credits in the available balance                       | More declines than a real product would make                                                     |
| Business-day calendar and interest day-count conventions                            | Wrong interest across weekends, holidays and month ends                                          |
| A first-order "would have flipped" check (an entry's own amount only)               | Knock-on effects (fees, other late entries) can hide or create a flip                            |

Three differences from real cores are kept **on purpose, because the spec's rules require them**:

- Past days' overdraft fees are charged and refunded automatically as balances are restated. Real cores charge on the day's balance and correct through operations.
- Events are applied in the order given, where a nightly batch would post credits before debits.
- No VAT is added to the fee.

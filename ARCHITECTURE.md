# Ledger core: architecture and trade-offs

The core keeps two append-only logs: ledger entries and authorization records. Every entry has a booking day (when it was learned) and a value day (when it counts). Each account keeps a closing balance per value day, and every entry adds its amount from its value day forward. A back-valued entry therefore restates later days by a delta, the way core banking systems keep value-dated balances (Temenos T24's `ACCT.ACTIVITY`). Holds live in the authorization log, not the ledger. Fees and interest are worked out at each day's close, and corrections are always new entries. Numbers come from `pnpm scale`: synthetic accounts with 10 events a day, 5% of them back-valued, run single-threaded on Node 26 in a 16-vCPU virtual machine. Timings there vary by about 20% between runs, so they are given as ranges. "100×" is 1,000 accounts against the 10-account base case.

## 1. Append-only at 100× volume

**Today, the first thing to break at 100× is the daily close.** It visits every account, dormant ones included, so its cost grows with the number of accounts, not with activity. Right behind it is the idempotency map, the one store _every_ incoming event reads. The fix is to close only accounts with a balance, a hold or activity, and the cut described below.

**What broke first in the original version was not append-only either. It was reads that ignored account boundaries.** Every balance, interest and authorization lookup scanned _every account's_ records:

| Load (events)                          | First version                 | Now       |
| :------------------------------------- | :---------------------------- | :-------- |
| 100 accounts × 30 days (30,000)        | 220.7 s                       | 0.7–1.1 s |
| 1,000 accounts × 6 days (60,000, 100×) | > 53 min (stopped unfinished) | 1.5–2.2 s |

Three changes fixed it, each already standard in core banking systems:

- **Partition reads by account**, because accounts never interact.
- **Keep value-dated balances as deltas.**
- **Re-check each close only from the earliest value day an event touched.** An untouched account costs one day per close, not its history.

Run time is now roughly linear: 25–35 µs per event, at 6 days and at 90, with the control report on or off.

**Where state accumulates.** Everything is kept. What matters is which state a _new operation_ still has to read:

| State                    | Still read by new operations                                    | Natural cut                                    |
| :----------------------- | :-------------------------------------------------------------- | :--------------------------------------------- |
| Ledger entries           | Only by reversals and fee refunds; balances read per-day totals | Last capitalization, after the reversal window |
| Per-day balances         | Open value days                                                 | Same; older days become one opening balance    |
| Interest journal         | Until capitalized                                               | Capitalization                                 |
| Authorization log        | Open holds; finished ones within the late-presentment window    | When that window closes                        |
| Idempotency map (hashes) | **Every incoming event**                                        | Retention window (7 days here)                 |

**The cheapest structural change is one cut day, and storage partitioned by period.** The cut day is the earliest of the last capitalization and today minus each window (back-value limit, late presentment, reversal, idempotency retention). In a database, partitions before the cut are archived, and each account's opening balance is carried forward. An operation that would need to read below the cut is refused as too old, or routed to operations.

The engine already enforces this for the store every event reads. Events dated before the idempotency cut are refused (`EventTooOld`) _before_ the resend check, so the answer doesn't depend on whether an old id was archived.

## 2. Value-dated entries in a UAE-licensed bank

A back-valued entry changes days the customer, the regulator and the bank's books have already seen.

- **Customers and tax.** The CBUAE Consumer Protection Regulation and Standards require fees to be disclosed up front and not unreasonable. A fee charged and later refunded must be explainable from the records. Here the originals stay, and each refund or adjustment is its own dated entry. Explicit fees carry 5% VAT, so a refund also needs a VAT adjustment.
- **Books and returns.** Entries value-dated into a period already reported need a current-period correction, not a silent change to the past. Real cores lock the past at the last interest payout: Finacle and FLEXCUBE post recomputed interest for a paid period as a current-period adjustment.
- **Fraud and AML.** Back-dating can dodge a fee, earn interest on money that wasn't there, or blur the timeline monitoring relies on. The insider case is the hardest to see.
- **Decisions on a wrong balance.** Auth-B was declined against a balance that only existed because of an entry later reversed. The reversal restores the money, not the decline. That is the deliberately failing test.

**The one control I would add, and have built: a back-value limit with maker-checker approval.** Its daily exception report is how the control's decisions are seen and acted on.

- **The limit.** It follows Oracle FLEXCUBE's "Back Value Days". Within the limit an entry posts normally. Beyond it, it needs a second approver and a reason code; without one the bank chooses _error_ (block), _override_ (post and log) or _ignore_. The value date is never moved.
- **The report.** It lists every back-valued entry, its approval status, and the authorization decisions it would have flipped had it been known.
- **On the stream** (limit 0, override) it flags the three back-valued events. It flips Auth-B, and finds a case nothing else flagged: **Auth-A was approved against money a later entry showed was not there, and then settled.** That is credit exposure, found by the control rather than by a complaint.
- **The reason code** is also what fee policy needs: refund automatically for a bank error, send a chargeback to review.

## 3. Authorization lifecycle

States: APPROVED (holding funds), DECLINED, SETTLED, EXPIRED. Every ending other than a settlement that matches its hold:

| How it ends                         | Real-world scenario                                              | Model                                                   | Behaviour I would mandate                                             |
| :---------------------------------- | :--------------------------------------------------------------- | :------------------------------------------------------ | :-------------------------------------------------------------------- |
| **Declined**                        | Insufficient funds (Auth-B)                                      | No hold; a status, not an error                         | Final. If its balance is later restated, flag it (the control report) |
| **Settled below the hold**          | Tip adjustment, split shipment (Auth-A)                          | Posts 185, releases the 200 hold (15 back to available) | Follow the network: release on final clearing, keep on multi-clearing |
| **Expired**                         | Merchant never presents (hotel, fuel)                            | Released at close of decision day + 7                   | Expiry per network and type (Visa 5–30 days, Mastercard 7 or 30)      |
| **Settled after expiry**            | Late presentment                                                 | Posted and flagged; no hold to release                  | Post it (the issuer still owes the network), review dispute rights    |
| **Settlement above hold**           | Tips, fuel                                                       | Rejected; stays open until expiry                       | Accept within a per-merchant-category tolerance                       |
| **Still approved at the end**       | Never presented within the window (Auth-B, had it been approved) | Hold stays active until day + 7                         | Correct: it still reduces available. Report open holds at period end  |
| **Merchant cancels** (not modelled) | Order cancelled before clearing                                  | Not modelled; waits for expiry                          | An authorization-reversal message releases the hold at once           |

Settlements to the wrong account and reused authorization ids are rejected with typed errors. A settlement with no authorization at all (Auth-Z) is rejected and nothing posts. In production the issuer may still owe the network, so it belongs in a suspense account for investigation.

## 4. What I cut, and why

Each cut kept the core small enough to reason about exactly:

| Cut                                                                   | Production risk deferred                                                    |
| :-------------------------------------------------------------------- | :-------------------------------------------------------------------------- |
| Double-entry (fee income, interest expense, settlement clearing legs) | No reconciliation against the general ledger                                |
| Suspense account; merchant cancellation; settlement tolerance         | Money owed to the network unrecorded; holds linger; valid tips rejected     |
| Reason codes driving fee policy                                       | Every reversal refunds its fees, even after a customer chargeback           |
| Archiving below the cut (rule enforced, nothing dropped)              | Memory grows with history until a real store archives by period             |
| Persistence and concurrency                                           | No crash recovery; parallel posting unproven                                |
| FX fees, overdraft limits, business calendar, day-count conventions   | Fee gaps for BHD accounts, extra declines, wrong interest across month ends |
| First-order "would have flipped" check                                | Knock-on effects of a late entry can hide or create a flip                  |

Kept different from real cores **on purpose**:

- Past days' fees are charged automatically when a back-valued entry makes a day negative, because the spec's fee rule is about each day's closing balance. Refunding them when the day is restated back is my choice, not the rules' (a reversal shouldn't leave the customer paying for the bank's correction). Real cores do both through operations.
- Events are applied in the order the spec gives (a nightly batch posts credits first).
- No VAT is added to the fee, which the spec fixes at 25.00.
